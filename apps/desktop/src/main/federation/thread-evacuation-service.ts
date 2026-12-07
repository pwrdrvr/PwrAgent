import { randomUUID } from "node:crypto";
import type { AppServerBackendKind } from "@pwragent/shared/contracts/normalized-app-server";
import type {
  HandoffInstanceThreadRequest,
  HandoffInstanceThreadResult,
  StartThreadEvacuationRequest,
  ThreadEvacuationSnapshot,
  ThreadEvacuationThreadState,
  ThreadHandoffContinuationChoice,
  ThreadHandoffProgress,
  ThreadHandoffSummarizeState,
} from "@pwragent/shared/contracts/thread-instance-handoff";
import type { ThreadHandoffSendOptions, ThreadHandoffSummary } from "./thread-instance-handoff-service";

/** Summaries written at once. Bounded so a bulk move does not trip provider rate limits. */
export const EVACUATE_SUMMARY_CONCURRENCY = 4;
/** Transfers at once. They share one link to the receiver. */
export const EVACUATE_TRANSFER_CONCURRENCY = 2;
/** Most threads one run moves. */
export const EVACUATE_MAX_THREADS = 200;

export type ThreadEvacuationDependencies = {
  summarize: (params: {
    targetInstanceId: string;
    backend: AppServerBackendKind;
    threadId: string;
    handoffId: string;
    choice: ThreadHandoffContinuationChoice;
    signal: AbortSignal;
    onState: (state: ThreadHandoffSummarizeState) => void;
  }) => Promise<ThreadHandoffSummary>;
  send: (request: HandoffInstanceThreadRequest, options: ThreadHandoffSendOptions) => Promise<HandoffInstanceThreadResult>;
  /**
   * Refuses new turns on a summarized thread until its transfer settles, so
   * nothing the summary does not describe can happen before the move.
   * Returns the release, which is safe to call more than once.
   */
  hold?: (params: { backend: AppServerBackendKind; threadId: string; machine: string }) => () => void;
  onUpdate: (snapshot: ThreadEvacuationSnapshot) => void;
  now?: () => number;
  newId?: () => string;
  summaryConcurrency?: number;
  transferConcurrency?: number;
  /** Coalesces rapid in-phase progress updates before cloning the full snapshot. */
  progressThrottleMs?: number;
};

/**
 * At most `limit` at once. A finished holder hands its slot straight to the
 * next waiter, so a newcomer can never take it in between.
 */
function semaphore(limit: number) {
  let active = 0;
  const waiting: (() => void)[] = [];
  return async <T>(work: () => Promise<T>): Promise<T> => {
    if (active >= limit) {
      await new Promise<void>((resolve) => waiting.push(resolve));
    } else {
      active += 1;
    }
    try {
      return await work();
    } finally {
      const next = waiting.shift();
      if (next) next();
      else active -= 1;
    }
  };
}

type Entry = {
  state: ThreadEvacuationThreadState;
  request: StartThreadEvacuationRequest["threads"][number];
  summary?: ThreadHandoffSummary;
  controller: AbortController;
  /** Set from the moment the summary is written until the transfer settles. */
  releaseHold?: () => void;
};

type Run = {
  snapshot: ThreadEvacuationSnapshot;
  request: StartThreadEvacuationRequest;
  entries: Entry[];
  cancelled: boolean;
};

const SETTLED = new Set(["moved", "failed", "cancelled"]);

/**
 * Move Work to Another Machine: moves many threads to one machine. Each
 * thread writes its summary (running turns wrap up, all at once up to a
 * bound) and then transfers, two at a time, through the single-thread
 * handoff. A thread moves or stays exactly as a single Move would leave it;
 * one thread's failure never stops the others. State lives in memory.
 */
export class ThreadEvacuationService {
  private run?: Run;
  private readonly now: () => number;
  private readonly newId: () => string;
  private readonly progressThrottleMs: number;
  private lastPublishedAt = 0;
  private progressTimer?: ReturnType<typeof setTimeout>;
  private revision = 0;

  constructor(private readonly deps: ThreadEvacuationDependencies) {
    this.now = deps.now ?? Date.now;
    this.newId = deps.newId ?? randomUUID;
    this.progressThrottleMs = Math.max(0, deps.progressThrottleMs ?? 0);
  }

  dispose(): void {
    if (this.progressTimer) {
      clearTimeout(this.progressTimer);
      this.progressTimer = undefined;
    }
    if (this.run) {
      for (const entry of this.run.entries) {
        if (!SETTLED.has(entry.state.status)) entry.controller.abort();
        this.releaseHold(entry);
      }
    }
  }

  isRunning(): boolean {
    return this.run?.snapshot.phase === "running";
  }

  snapshot(): ThreadEvacuationSnapshot | undefined {
    return this.run ? structuredClone(this.run.snapshot) : undefined;
  }

  start(request: StartThreadEvacuationRequest): ThreadEvacuationSnapshot {
    if (this.run?.snapshot.phase === "running") throw new Error("A move to another machine is already running.");
    if (!request || typeof request.targetInstanceId !== "string" || !request.targetInstanceId
      || !Array.isArray(request.threads) || request.threads.length === 0 || request.threads.length > EVACUATE_MAX_THREADS) {
      throw new Error("Select at least one thread.");
    }
    const seen = new Set<string>();
    for (const thread of request.threads) {
      const key = `${thread?.backend}:${thread?.threadId}`;
      if (!thread || typeof thread.threadId !== "string" || !thread.threadId || typeof thread.backend !== "string" || seen.has(key)) {
        throw new Error("Invalid thread selection.");
      }
      seen.add(key);
    }
    const entries: Entry[] = request.threads.map((thread) => ({
      request: thread,
      controller: new AbortController(),
      state: {
        backend: thread.backend, threadId: thread.threadId, handoffId: this.newId(), status: "queued",
        ...(thread.title ? { title: thread.title } : {}),
      },
    }));
    const run: Run = {
      request, entries, cancelled: false,
      snapshot: {
        evacuationId: this.newId(), revision: ++this.revision, targetInstanceId: request.targetInstanceId,
        ...(request.targetLabel ? { targetLabel: request.targetLabel } : {}),
        phase: "running", quitWhenDone: request.quitWhenDone === true, startedAt: this.now(),
        threads: entries.map((entry) => entry.state),
      },
    };
    this.run = run;
    void this.drive(run, entries);
    this.publish(run);
    return structuredClone(run.snapshot);
  }

  /** Stops what has not reached the receiver. Threads already moved stay moved. */
  cancel(evacuationId: string): void {
    const run = this.current(evacuationId);
    if (run.snapshot.phase !== "running") return;
    run.cancelled = true;
    for (const entry of run.entries) {
      if (entry.state.status === "queued") {
        entry.state.status = "cancelled";
        delete entry.state.progress;
        entry.controller.abort();
      } else if (!SETTLED.has(entry.state.status) && entry.state.progress?.cancelable !== false) {
        entry.controller.abort();
        // A summarized thread waiting for a transfer slot is released now,
        // not when a slot frees up and its turn finds the run cancelled.
        if (entry.state.status !== "transferring") this.releaseHold(entry);
      }
    }
    this.finishIfSettled(run);
    run.snapshot.revision = ++this.revision;
    this.publish(run);
  }

  /** Runs the failed threads again, refreshing summaries before re-acquiring move holds. */
  retryFailed(evacuationId: string): ThreadEvacuationSnapshot {
    const run = this.current(evacuationId);
    if (run.snapshot.phase === "running") throw new Error("Wait for the current threads to finish.");
    const failed = run.entries.filter((entry) => entry.state.status === "failed");
    if (!failed.length) return structuredClone(run.snapshot);
    run.cancelled = false;
    run.snapshot.phase = "running";
    for (const entry of failed) {
      entry.controller = new AbortController();
      entry.state.handoffId = this.newId();
      entry.state.status = "queued";
      // Once the move hold was released on failure, the thread could run more turns;
      // refresh the summary so retry drains any active turn and captures new work.
      delete entry.summary;
      delete entry.state.error;
      delete entry.state.progress;
    }
    run.snapshot.revision = ++this.revision;
    void this.drive(run, failed);
    this.publish(run);
    return structuredClone(run.snapshot);
  }

  private current(evacuationId: string): Run {
    const run = this.run;
    if (!run || run.snapshot.evacuationId !== evacuationId) throw new Error("That move is no longer running.");
    return run;
  }

  private async drive(run: Run, entries: Entry[]): Promise<void> {
    const summaries = semaphore(this.deps.summaryConcurrency ?? EVACUATE_SUMMARY_CONCURRENCY);
    const transfers = semaphore(this.deps.transferConcurrency ?? EVACUATE_TRANSFER_CONCURRENCY);
    await Promise.all(entries.map(async (entry) => {
      try {
        await this.moveOne(run, entry, summaries, transfers);
      } catch (error) {
        this.releaseHold(entry);
        delete entry.summary;
        if (entry.state.status !== "cancelled") {
          const aborted = entry.controller.signal.aborted
            || (error instanceof Error && error.name === "AbortError");
          entry.state.status = aborted ? "cancelled" : "failed";
          if (entry.state.status === "failed") entry.state.error = error instanceof Error ? error.message : String(error);
        }
        delete entry.state.progress;
      }
      this.finishIfSettled(run);
      run.snapshot.revision = ++this.revision;
      if (run.snapshot.phase === "running") this.publishProgress(run);
      else this.publish(run);
    }));
  }

  private async moveOne(
    run: Run,
    entry: Entry,
    summaries: ReturnType<typeof semaphore>,
    transfers: ReturnType<typeof semaphore>,
  ): Promise<void> {
    const signal = entry.controller.signal;
    const choice: ThreadHandoffContinuationChoice = { ...run.request.defaults, ...entry.request.continuation };
    const progress = (update: Partial<ThreadHandoffProgress> & Pick<ThreadHandoffProgress, "phase">): void => {
      if (SETTLED.has(entry.state.status) || run.snapshot.phase !== "running") return;
      entry.state.progress = {
        handoffId: entry.state.handoffId, sourceThreadId: entry.state.threadId,
        link: "connected", cancelable: true, transport: "resumable",
        ...entry.state.progress, ...update,
      };
      run.snapshot.revision = ++this.revision;
      this.publishProgress(run);
    };
    if (!entry.summary) {
      signal.throwIfAborted();
      entry.summary = await summaries(async () => {
        signal.throwIfAborted();
        entry.state.status = "summarizing";
        progress({ phase: "summarize" });
        return await this.deps.summarize({
          targetInstanceId: run.request.targetInstanceId,
          backend: entry.state.backend, threadId: entry.state.threadId, handoffId: entry.state.handoffId,
          choice, signal, onState: (summarize) => progress({ phase: "summarize", summarize }),
        });
      });
    }
    signal.throwIfAborted();
    // No await between the summary and the hold: no turn can start between them.
    if (!entry.releaseHold && this.deps.hold) {
      entry.releaseHold = this.deps.hold({
        backend: entry.state.backend, threadId: entry.state.threadId,
        machine: run.request.targetLabel ?? "another machine",
      });
    }
    const result = await transfers(async () => {
      signal.throwIfAborted();
      entry.state.status = "transferring";
      progress({ phase: "package" });
      return await this.deps.send({
        handoffId: entry.state.handoffId,
        sourceThreadId: entry.state.threadId, sourceBackend: entry.state.backend,
        targetInstanceId: run.request.targetInstanceId, operation: "move",
        ...(entry.request.targetRepositoryPath ? { targetRepositoryPath: entry.request.targetRepositoryPath } : {}),
        continuation: choice,
      }, {
        signal, summary: entry.summary!,
        onProgress: (update) => {
          if (update.handoffId === entry.state.handoffId) progress(update);
        },
      });
    });
    entry.state.status = "moved";
    entry.state.result = result;
    delete entry.state.progress;
    // The move locked the source; the lock refuses turns from here on.
    this.releaseHold(entry);
  }

  private releaseHold(entry: Entry): void {
    const release = entry.releaseHold;
    entry.releaseHold = undefined;
    release?.();
  }

  private finishIfSettled(run: Run): void {
    if (run.snapshot.phase !== "running" || !run.entries.every((entry) => SETTLED.has(entry.state.status))) return;
    run.snapshot.phase = run.entries.some((entry) => entry.state.status === "failed")
      ? "partial"
      : (run.cancelled || run.entries.some((entry) => entry.state.status === "cancelled")) ? "cancelled" : "done";
  }

  private publish(run: Run): void {
    if (this.run !== run) return;
    if (this.progressTimer) {
      clearTimeout(this.progressTimer);
      this.progressTimer = undefined;
    }
    this.lastPublishedAt = this.now();
    this.deps.onUpdate(structuredClone(run.snapshot));
  }

  private publishProgress(run: Run): void {
    if (this.run !== run) return;
    if (this.progressThrottleMs <= 0) {
      this.publish(run);
      return;
    }
    const remaining = this.lastPublishedAt + this.progressThrottleMs - this.now();
    if (remaining <= 0) {
      this.publish(run);
      return;
    }
    if (this.progressTimer) return;
    this.progressTimer = setTimeout(() => {
      this.progressTimer = undefined;
      this.publish(run);
    }, remaining);
  }
}
