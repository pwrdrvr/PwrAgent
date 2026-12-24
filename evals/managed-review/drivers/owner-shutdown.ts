import {
  disposeAppState,
  isAppStateInitialized,
} from "@pwragent/desktop-main/storage/desktop-state-lifecycle";
import {
  disposeOwnerServices,
  disposeOwnerServicesSync,
  prepareOwnerShutdown,
} from "@pwragent/desktop-main/owner-services";

export const deadlineExceeded = Symbol("deadline exceeded");

export async function beforeDeadline<T>(
  operation: Promise<T>,
  timeout: number,
): Promise<T | typeof deadlineExceeded> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([operation, new Promise<typeof deadlineExceeded>((resolve) => {
      timer = setTimeout(() => resolve(deadlineExceeded), Math.max(0, timeout));
    })]);
  } finally {
    clearTimeout(timer);
  }
}

async function shutDownOwner(reason: string, stopListening: () => void): Promise<void> {
  stopListening();
  prepareOwnerShutdown();
  try {
    if (await beforeDeadline(disposeOwnerServices(reason), 10_000) === deadlineExceeded) {
      throw new Error("Headless owner shutdown did not complete.");
    }
  } finally {
    if (isAppStateInitialized()) {
      disposeOwnerServicesSync();
      disposeAppState();
    }
  }
}

/**
 * Do an eval's work, then shut the headless owner down. A failed shutdown fails a
 * run that succeeded. When the run had already failed, its own error is the one
 * thrown, and the shutdown failure goes to `reportHiddenFailure`.
 */
export async function runThenShutDownOwner(
  { reason, stopListening, reportHiddenFailure }: {
    reason: string;
    stopListening: () => void;
    reportHiddenFailure: (error: unknown) => void;
  },
  run: () => Promise<void>,
): Promise<void> {
  try {
    await run();
  } catch (runError) {
    await shutDownOwner(reason, stopListening).catch(reportHiddenFailure);
    throw runError;
  }
  await shutDownOwner(reason, stopListening);
}
