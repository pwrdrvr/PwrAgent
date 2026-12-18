import { IterableMapper } from "@shutterstock/p-map-iterable";
import { GIT_METADATA_CAPACITY_CHANGED, runGitCommand } from "../app-server/git-executable";
import { prGitSubprocessCaller } from "../diagnostics/git-subprocess-diagnostics";
import { gitLaunchCircuitBreaker } from "../git-info/git-launch-circuit-breaker";

// All PR consumers share these slots, including filesystem probes, Git ref
// reads, and SSH config expansion. Timeouts start only after admission.
const MAX_ACTIVE_PROCESSES = 8;
const FILE_PROBE_TIMEOUT_MS = process.platform === "win32" ? 1_000 : 500;
const FILE_PROBE_MAX_DURATION_MS = process.platform === "win32" ? 5_000 : 3_000;
// Each ref probe awaits only one filesystem request at a time. Leave at
// least one libuv worker for the owner's other I/O, including Git startup.
const poolSize = process.env.UV_THREADPOOL_SIZE ?? "4";
const MAX_ACTIVE_FILE_PROBES = /^[0-9]{1,4}$/.test(poolSize)
  ? Math.max(0, Math.min(4, Number(poolSize)) - 1) : 0;
let activeFileProbes = 0;
let timedOutFileProbes = 0;
export const PR_METADATA_PRIORITY = { paused: Number.NEGATIVE_INFINITY, background: 0, page: 1, selected: 2 };

export type PrMetadataDemand = {
  allowForgeLookup?: false;
  signal?: AbortSignal;
  priority?: () => number;
  /** Cancel readers whose owner version changed silently before another Git start. */
  checkGitDemand?: () => void;
  /** Paired notifications while this read waits for sidebar launch capacity. */
  checkoutWaitChanged?: (waiting: boolean) => void;
};

type ProcessJob = {
  demand?: PrMetadataDemand;
  fileProbe: boolean;
  gitRead: boolean;
  run: (fileSlot: boolean) => Promise<void>;
};
const waiting = new Set<ProcessJob>();
let wake: (() => void) | undefined;

function wakeProcessJobs(): void {
  const notify = wake;
  wake = undefined;
  notify?.();
}

async function* processJobs(): AsyncGenerator<{ job: ProcessJob; fileSlot: boolean }> {
  for (;;) {
    let next: ProcessJob | undefined;
    let priority = Number.NEGATIVE_INFINITY;
    let wakeIn = Infinity;
    const backgroundDelay = gitLaunchCircuitBreaker.metadataReadDelayMs();
    const selectedDelay = gitLaunchCircuitBreaker.metadataReadDelayMs(true);
    const fileSlotAvailable = activeFileProbes < MAX_ACTIVE_FILE_PROBES;
    const fileProbesCanFinish = timedOutFileProbes < activeFileProbes;
    for (const job of waiting) {
      // Priority can change when a selected thread joins a queued lookup.
      const candidate = job.demand?.priority?.() ?? PR_METADATA_PRIORITY.background;
      if (candidate <= priority) continue;
      if (job.gitRead) {
        const delay = candidate >= PR_METADATA_PRIORITY.selected ? selectedDelay : backgroundDelay;
        if (delay) {
          wakeIn = Math.min(delay, wakeIn);
          continue;
        }
      }
      // Wait behind healthy file probes without taking a mapper slot. A
      // selected reader or a fully stalled pool can go straight to Git.
      if (job.fileProbe && !fileSlotAvailable && fileProbesCanFinish && candidate < PR_METADATA_PRIORITY.selected) continue;
      if (candidate > priority) {
        next = job;
        priority = candidate;
      }
      if (priority === PR_METADATA_PRIORITY.selected) break;
    }
    if (!next) {
      let timer: NodeJS.Timeout | undefined;
      await new Promise<void>((resolve) => {
        wake = resolve;
        if (Number.isFinite(wakeIn)) timer = setTimeout(wakeProcessJobs, wakeIn);
      });
      clearTimeout(timer);
      continue;
    }
    waiting.delete(next);
    const fileSlot = next.fileProbe && fileSlotAvailable;
    // Reserve before yielding because the mapper can pull several jobs.
    if (fileSlot) activeFileProbes++;
    yield { job: next, fileSlot };
  }
}

const processes = new IterableMapper(processJobs(), async ({ job, fileSlot }) => {
  await job.run(fileSlot);
  return true;
}, { concurrency: MAX_ACTIVE_PROCESSES, maxUnread: MAX_ACTIVE_PROCESSES });
void (async () => {
  for await (const _completed of processes) {
    // Each job settles its own caller. Drain results to keep pulling jobs.
  }
})();

async function enqueueProcess<T>(
  run: (fileSlot: boolean) => Promise<T>, demand?: PrMetadataDemand, fileProbe = false, gitRead = false,
): Promise<T> {
  const signal = demand?.signal;
  signal?.throwIfAborted();
  // The process mapper drains on its own async chain. Keep the caller that
  // queued the observation, including when another reader raises its priority.
  const caller = prGitSubprocessCaller.getStore();
  return await new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      if (waiting.delete(job)) wakeProcessJobs();
      reject(signal?.reason);
    };
    const job: ProcessJob = { demand, fileProbe, gitRead, run: async (fileSlot) => {
      signal?.removeEventListener("abort", onAbort);
      if (fileSlot && signal?.aborted) {
        activeFileProbes--;
        wakeProcessJobs();
      }
      try {
        signal?.throwIfAborted();
        resolve(await prGitSubprocessCaller.run(caller, run, fileSlot));
      } catch (error) {
        reject(error);
      }
    } };
    waiting.add(job);
    signal?.addEventListener("abort", onAbort, { once: true });
    wakeProcessJobs();
  });
}

export function runPrMetadataProcess<T>(run: () => Promise<T>, demand?: PrMetadataDemand): Promise<T> {
  return enqueueProcess(run, demand);
}

export type PrMetadataFileProbeOptions = {
  inactivityTimeoutMs?: number;
  maxDurationMs?: number;
};

export async function runPrMetadataFileProbe<T>(
  read: (signal: AbortSignal, heartbeat: () => void) => Promise<T>,
  demand?: PrMetadataDemand,
  options?: PrMetadataFileProbeOptions,
): Promise<T | undefined> {
  demand?.signal?.throwIfAborted();
  if (MAX_ACTIVE_FILE_PROBES === 0) return undefined;
  const inactivityTimeoutMs = options?.inactivityTimeoutMs ?? FILE_PROBE_TIMEOUT_MS;
  const maxDurationMs = Math.max(inactivityTimeoutMs, options?.maxDurationMs ?? FILE_PROBE_MAX_DURATION_MS);
  return await enqueueProcess(async (fileSlot) => {
    if (!fileSlot) return undefined;
    const controller = new AbortController();
    const demandSignal = demand?.signal;
    const signal = demandSignal ? AbortSignal.any([demandSignal, controller.signal]) : controller.signal;
    let timedOut = false;
    let operationSettled = false;
    let inactivityTimer: ReturnType<typeof setTimeout> | undefined;
    let maxDurationTimer: ReturnType<typeof setTimeout> | undefined;
    let resolveTimeout: (() => void) | undefined;
    const clearTimers = () => {
      clearTimeout(inactivityTimer);
      clearTimeout(maxDurationTimer);
    };
    const triggerTimeout = () => {
      if (operationSettled || timedOut) return;
      timedOut = true;
      clearTimers();
      timedOutFileProbes++;
      controller.abort();
      wakeProcessJobs();
      resolveTimeout?.();
    };
    const heartbeat = () => {
      if (operationSettled || timedOut || signal.aborted) return;
      clearTimeout(inactivityTimer);
      inactivityTimer = setTimeout(triggerTimeout, inactivityTimeoutMs);
    };
    const operation = Promise.resolve().then(() => read(signal, heartbeat)).catch(() => undefined).finally(() => {
      // The deadline or cancellation can free the mapper slot while a libuv
      // worker is still blocked. Keep the filesystem reservation and stall
      // timers armed until the operation settles so abandoned hung workers
      // still trip `timedOutFileProbes` instead of deadlocking the pool.
      operationSettled = true;
      clearTimers();
      activeFileProbes--;
      if (timedOut) timedOutFileProbes--;
      wakeProcessJobs();
    });
    let onDemandAbort: (() => void) | undefined;
    const timeoutOrAbort = new Promise<undefined>((resolve) => {
      resolveTimeout = () => resolve(undefined);
      inactivityTimer = setTimeout(triggerTimeout, inactivityTimeoutMs);
      if (maxDurationMs > inactivityTimeoutMs) {
        maxDurationTimer = setTimeout(triggerTimeout, maxDurationMs);
      }
      if (demandSignal) {
        onDemandAbort = () => resolve(undefined);
        if (demandSignal.aborted) onDemandAbort();
        else demandSignal.addEventListener("abort", onDemandAbort, { once: true });
      }
    });
    try {
      const result = await Promise.race([operation, timeoutOrAbort]);
      demandSignal?.throwIfAborted();
      return result;
    } finally {
      if (demandSignal && onDemandAbort) demandSignal.removeEventListener("abort", onDemandAbort);
      resolveTimeout = undefined;
    }
  }, demand, true);
}

export async function runPrMetadataGit(
  cwd: string, args: string[], options: Parameters<typeof runGitCommand>[2],
  demand?: PrMetadataDemand, onAdmitted?: () => void,
): ReturnType<typeof runGitCommand> {
  const sidebar = options?.stackCheckoutSource === "sidebar";
  const signal = options?.signal && demand?.signal ? AbortSignal.any([options.signal, demand.signal])
    : options?.signal ?? demand?.signal;
  const launchOptions = {
    ...options,
    metadataRead: {
      signal, selected: () => (demand?.priority?.() ?? 0) >= PR_METADATA_PRIORITY.selected,
      requeue: !sidebar,
    },
    onAdmitted,
    beforeSpawn: (executable: string, env: NodeJS.ProcessEnv) => {
      demand?.signal?.throwIfAborted();
      return options?.beforeSpawn?.(executable, env);
    },
    checkoutWaitChanged: demand?.checkoutWaitChanged ?? options?.checkoutWaitChanged,
    checkDemand: () => {
      demand?.checkGitDemand?.();
      demand?.signal?.throwIfAborted();
      options?.checkDemand?.();
    },
  };
  const schedule = (launch: () => ReturnType<typeof runGitCommand>) =>
    enqueueProcess(() => launch(), { ...demand, signal }, false, true);
  // runGitCommand reserves sidebar checkout capacity before taking a pool
  // slot. All commands check their readers after resolving the executable.
  if (sidebar) {
    return await runGitCommand(cwd, args, { ...launchOptions, signal: options.signal ?? demand?.signal }, schedule);
  }
  for (;;) {
    try {
      return await schedule(() => runGitCommand(cwd, args, launchOptions));
    } catch (error) {
      if (error !== GIT_METADATA_CAPACITY_CHANGED) throw error;
    }
  }
}

/** A queued or running observation stays owned until its last reader leaves. */
export class SharedPrMetadataRead<T> {
  private readonly controller = new AbortController();
  private readonly readers = new Set<PrMetadataDemand>();
  private readonly result: Promise<T>;
  private checkoutWaits = 0;
  readonly signal = this.controller.signal;

  constructor(run: (demand: PrMetadataDemand) => Promise<T>) {
    this.result = Promise.resolve().then(() => run({
      signal: this.signal,
      checkGitDemand: () => {
        for (const reader of this.readers) reader.checkGitDemand?.();
      },
      checkoutWaitChanged: waiting => {
        this.checkoutWaits += waiting ? 1 : -1;
        if (this.checkoutWaits === (waiting ? 1 : 0)) {
          for (const reader of this.readers) reader.checkoutWaitChanged?.(waiting);
        }
      },
      priority: () => {
        let priority = this.readers.size ? PR_METADATA_PRIORITY.paused : PR_METADATA_PRIORITY.background;
        for (const reader of this.readers) priority = Math.max(priority, reader.priority?.() ?? PR_METADATA_PRIORITY.background);
        return priority;
      },
    }));
  }

  async read(demand?: PrMetadataDemand): Promise<T> {
    const signal = demand?.signal;
    signal?.throwIfAborted();
    const reader = { ...demand };
    this.readers.add(reader);
    // A new reader can revive a shared job paused by its previous demand.
    wakeProcessJobs();
    let onAbort: (() => void) | undefined;
    try {
      if (this.checkoutWaits) reader.checkoutWaitChanged?.(true);
      signal?.throwIfAborted();
      if (!signal) return await this.result;
      return await new Promise<T>((resolve, reject) => {
        onAbort = () => {
          this.remove(reader);
          reject(signal.reason);
        };
        signal.addEventListener("abort", onAbort, { once: true });
        void this.result.then(resolve, reject);
      });
    } finally {
      if (onAbort) signal?.removeEventListener("abort", onAbort);
      this.remove(reader);
    }
  }

  private remove(reader: PrMetadataDemand): void {
    if (!this.readers.delete(reader)) return;
    if (this.checkoutWaits) reader.checkoutWaitChanged?.(false);
    if (this.readers.size === 0) this.controller.abort();
  }
}
