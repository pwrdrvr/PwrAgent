import { buildThreadIdentityKey } from "@pwragent/shared/contracts/navigation";
import type { DesktopBackendRegistry } from "./app-server/backend-registry";
import type { AppServerBackendKind } from "@pwragent/shared/contracts/normalized-app-server";

export async function withModelProviderSlot<T>(
  host: Pick<DesktopBackendRegistry, "getProviderConcurrencyScheduler" | "onProviderConcurrencyAdmitted">
    & Partial<Pick<DesktopBackendRegistry, "getActiveTurnForThread">>,
  provider: AppServerBackendKind, automationRunId: string, signal: AbortSignal,
  start: (bind: (threadId: string) => void) => Promise<T>,
): Promise<T> {
  const scheduler = host.getProviderConcurrencyScheduler();
  // This namespace routes admissions to PR listeners instead of the ordinary
  // turn queue. Each isolated worker owns a distinct slot, even for one PR.
  const id = "pr-auto-dispatch:conflict-worker:" + automationRunId;
  let acquired = false;
  let key = id;
  let bound: string | undefined;
  const bind = (threadId: string) => {
    signal.throwIfAborted();
    const next = buildThreadIdentityKey(provider, threadId);
    if (bound !== undefined) {
      if (next !== key || !scheduler.isThreadInFlight(provider, key)) throw Error("Worker reservation lost.");
      return;
    }
    scheduler.markInFlight(provider, next, id);
    key = next;
    bound = threadId;
  };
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
    const result = await start(bind);
    completed = true;
    return result;
  } finally {
    signal.removeEventListener("abort", abort);
    unsubscribe();
    if (!acquired) scheduler.cancelWait(id);
    else if (!bound || !host.getActiveTurnForThread?.({ backend: provider, threadId: bound })) {
      // A live registered turn owns its slot until the normal unregister.
      scheduler.releaseSlot(provider, key, completed ? "completed" : signal.aborted ? "cancelled" : "failed");
    }
  }
}
