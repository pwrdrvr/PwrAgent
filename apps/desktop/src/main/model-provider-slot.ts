import type { DesktopBackendRegistry } from "./app-server/backend-registry";
import type { AppServerBackendKind } from "@pwragent/shared/contracts/normalized-app-server";

export async function withModelProviderSlot<T>(
  host: Pick<DesktopBackendRegistry, "getProviderConcurrencyScheduler" | "onProviderConcurrencyAdmitted">,
  provider: AppServerBackendKind, automationRunId: string, signal: AbortSignal, start: () => Promise<T>,
): Promise<T> {
  const scheduler = host.getProviderConcurrencyScheduler();
  // This namespace routes admissions to PR listeners instead of the ordinary
  // turn queue. Each isolated worker owns a distinct slot, even for one PR.
  const id = "pr-auto-dispatch:conflict-worker:" + automationRunId;
  let acquired = false;
  let completed = false;
  const ready = Promise.withResolvers<void>();
  const admit = () => {
    acquired = true;
    ready.resolve();
  };
  const unsubscribe = host.onProviderConcurrencyAdmitted(entries => {
    if (entries.some(entry => entry.id === id)) admit();
  });
  const abort = () => ready.resolve();
  signal.addEventListener("abort", abort, { once: true });
  try {
    signal.throwIfAborted();
    const slot = scheduler.requestSlot({ id, provider, threadKey: id, tier: "background" });
    if (slot.acquired) admit();
    await ready.promise;
    signal.throwIfAborted();
    const result = await start();
    completed = true;
    return result;
  } finally {
    signal.removeEventListener("abort", abort);
    unsubscribe();
    if (acquired) scheduler.releaseSlot(provider, id, completed ? "completed" : signal.aborted ? "cancelled" : "failed");
    else scheduler.cancelWait(id);
  }
}
