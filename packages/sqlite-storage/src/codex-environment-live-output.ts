import type { ThreadOverlayState } from "@pwragent/shared/contracts/navigation";

type Runtime = NonNullable<ThreadOverlayState["codexEnvironmentRuntime"]>;

/**
 * Live output of running environment actions, held in memory only.
 *
 * A detached action reports a fresh output snapshot every 500 ms while it
 * prints. Persisting each one rewrote the whole `threads.payload` row, so a
 * chatty dev server wrote WAL continuously. The tail is persisted at the run's
 * boundaries instead: exit, stop, failure and app shutdown. Any other write of
 * the thread's row also carries the current tail, since setters build their
 * row from a read that merges this layer.
 *
 * A live entry applies only while the stored run is still `started`. Once a
 * boundary write records the run as finished, the stored output wins and the
 * entry is pruned.
 */
export class CodexEnvironmentLiveOutput {
  private generation = 0;

  private readonly outputByThreadKey = new Map<string, { revision: number; runs: Map<string, string> }>();

  revisionFor(threadKey: string): number {
    return this.outputByThreadKey.get(threadKey)?.revision ?? 0;
  }

  set(threadKey: string, runId: string, output: string): void {
    const entry = this.outputByThreadKey.get(threadKey) ?? { revision: 0, runs: new Map<string, string>() };
    if (entry.runs.get(runId) === output) return;
    entry.runs.set(runId, output);
    entry.revision = ++this.generation;
    this.outputByThreadKey.set(threadKey, entry);
  }

  drop(threadKey: string, runId: string): void {
    const entry = this.outputByThreadKey.get(threadKey);
    if (!entry?.runs.delete(runId)) return;
    if (entry.runs.size) entry.revision = ++this.generation;
    else this.outputByThreadKey.delete(threadKey);
  }

  threadKeys(): string[] {
    return [...this.outputByThreadKey.keys()];
  }

  clear(): void {
    this.outputByThreadKey.clear();
  }

  /** Returns the same object when no live output applies. */
  apply<T extends ThreadOverlayState | undefined>(threadKey: string, overlay: T): T {
    const runs = this.outputByThreadKey.get(threadKey)?.runs;
    const runtime = overlay?.codexEnvironmentRuntime;
    if (!runs || !runtime) return overlay;
    const merged = applyToRuntime(runtime, runs);
    return merged === runtime ? overlay : { ...overlay, codexEnvironmentRuntime: merged };
  }

  /** Forget entries for runs the stored runtime no longer shows as running. */
  prune(threadKey: string, runtime: ThreadOverlayState["codexEnvironmentRuntime"]): void {
    const runs = this.outputByThreadKey.get(threadKey)?.runs;
    if (!runs) return;
    const running = new Set((runtime?.actionRuns ?? [])
      .filter((run) => run.status === "started")
      .map((run) => run.runId));
    for (const runId of runs.keys()) {
      if (!running.has(runId)) this.drop(threadKey, runId);
    }
  }
}

function applyToRuntime(runtime: Runtime, outputByRunId: Map<string, string>): Runtime {
  let changed = false;
  const actionRuns = runtime.actionRuns?.map((run) => {
    const output = outputByRunId.get(run.runId);
    if (output === undefined || run.status !== "started" || run.output === output) return run;
    changed = true;
    return { ...run, output };
  });
  return changed ? { ...runtime, actionRuns } : runtime;
}
