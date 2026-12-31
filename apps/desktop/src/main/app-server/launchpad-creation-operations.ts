import type {
  LaunchpadCreationRequest,
  LaunchpadCreationResponse,
  LaunchpadCreationStatus,
  MaterializeDirectoryLaunchpadRequest,
  MaterializeDirectoryLaunchpadResponse,
  CodexEnvironmentSetupProgressEvent,
  ThreadStartupStageId,
} from "@pwragent/shared/contracts/agent";
import {
  applySetupProgressToStartupStages,
  changeThreadStartupStage,
  settleThreadStartupStages,
  type ThreadStartupStageChange,
} from "@pwragent/shared/thread-startup-stages";

export const LAUNCH_RECEIPT_RETENTION_MS = 24 * 60 * 60 * 1000;

export class LaunchpadCreationCancelledError extends Error {
  constructor() {
    super("Thread startup cancelled. The submitted draft has been retained.");
    this.name = "LaunchpadCreationCancelledError";
  }
}

export class LaunchpadCreationOperation {
  readonly controller = new AbortController();
  readonly status: LaunchpadCreationStatus;
  promise?: Promise<MaterializeDirectoryLaunchpadResponse>;
  actionRunId?: string;
  workspaceRollback?: () => Promise<void>;

  constructor(request: MaterializeDirectoryLaunchpadRequest) {
    const now = Date.now();
    this.status = {
      operationId: request.operationId!,
      directoryKey: request.directoryKey,
      backend: request.launchpad?.backend,
      projectPath: request.launchpad?.directoryPath,
      title: request.input?.find((item) => item.type === "text")?.text ?? request.launchpad?.prompt,
      submittedAt: Number.isFinite(request.submittedAt) ? request.submittedAt! : now,
      startedAt: now,
      updatedAt: now,
      phase: "preparing",
      cancellable: true,
    };
  }

  check(): void {
    if (this.controller.signal.aborted) throw new LaunchpadCreationCancelledError();
  }

  update(update: Partial<LaunchpadCreationStatus>): void {
    Object.assign(this.status, update, { updatedAt: Date.now() });
  }

  /** A worktree or provider step; setup steps follow `setupProgress`. */
  stage(id: ThreadStartupStageId, change: ThreadStartupStageChange = "begin"): void {
    // Once cancelled, the running step ends as cancelled when the start does,
    // even if its work finished meanwhile.
    if (this.status.finishedAt || (this.controller.signal.aborted && change !== "begin")) return;
    this.update({ stages: changeThreadStartupStage(this.status.stages ?? [], id, change, Date.now()) });
  }

  setupProgress(event: Pick<CodexEnvironmentSetupProgressEvent, "phase" | "at" | "startedAt" | "durationMs">): void {
    if (this.status.finishedAt) return;
    // Cancelling stops the setup command, which then reports failure; the
    // step ends as cancelled when the start does.
    const settled = this.controller.signal.aborted && event.phase === "failed"
      ? { ...event, phase: "stdout" as const }
      : event;
    this.update({ stages: applySetupProgressToStartupStages(this.status.stages ?? [], settled) });
  }

  /** Ends the running step with the start: once, at the start's own end. */
  private finish(update: Partial<LaunchpadCreationStatus>, outcome?: "failed" | "cancelled"): void {
    const finishedAt = Date.now();
    const stages = this.status.stages && settleThreadStartupStages(this.status.stages, finishedAt, outcome);
    this.update({ ...update, ...(stages ? { stages } : {}), finishedAt, cancellable: false });
  }

  complete(result: MaterializeDirectoryLaunchpadResponse): void {
    this.finish({ result, phase: "completed" });
  }

  fail(error: unknown): void {
    const cancelled = error instanceof LaunchpadCreationCancelledError;
    this.finish({
      phase: cancelled ? "cancelled" : "failed",
      error: error instanceof Error ? error.message : String(error),
    }, cancelled ? "cancelled" : "failed");
  }

  /** No await between this gate and dispatch: cancellation has one ordering. */
  commit(): void {
    this.check();
    this.update({ phase: "dispatching", cancellable: false });
  }
}

/** Owner-memory only: output events and elapsed ticks never write SQLite. */
export class LaunchpadCreationOperations {
  private readonly operations = new Map<string, LaunchpadCreationOperation>();
  // Both expiry indexes are ordered by elapsed time. Pending launches never
  // enter the finished index and retain their receipt until they settle.
  private readonly finishedOperations = new Map<string, number>();
  private readonly cancelledBeforeStart = new Map<string, number>();

  constructor(private readonly elapsedNow: () => number = () => performance.now()) {}

  cancelAll(): void {
    for (const operation of this.operations.values()) {
      if (operation.status.cancellable && !operation.status.finishedAt) operation.controller.abort();
    }
  }

  private key(operationId: string, sourceInstanceId?: string): string {
    if (!operationId || operationId.length > 200) throw new Error("Invalid startup operation ID");
    return JSON.stringify([sourceInstanceId ?? "local", operationId]);
  }

  private prune(): void {
    const expiredBefore = this.elapsedNow() - LAUNCH_RECEIPT_RETENTION_MS;
    for (const [key, at] of this.finishedOperations) {
      if (at >= expiredBefore) break;
      this.finishedOperations.delete(key);
      this.operations.delete(key);
    }
    for (const [key, at] of this.cancelledBeforeStart) {
      if (at >= expiredBefore) break;
      this.cancelledBeforeStart.delete(key);
    }
  }

  manage(request: LaunchpadCreationRequest, sourceInstanceId?: string): LaunchpadCreationResponse {
    this.prune();
    const key = this.key(request.operationId, sourceInstanceId);
    const operation = this.operations.get(key);
    let cancellationAccepted: boolean | undefined;
    if (request.action === "cancel") {
      cancellationAccepted = !operation || operation.status.cancellable || operation.controller.signal.aborted;
      if (!operation) {
        // A cancel can overtake request preparation/attachment transfer. Keep
        // a tombstone so its eventual request cannot create a thread.
        this.cancelledBeforeStart.delete(key);
        this.cancelledBeforeStart.set(key, this.elapsedNow());
      } else if (cancellationAccepted && !operation.status.finishedAt) {
        operation.update({ phase: "cancelling", cancellable: false });
        operation.controller.abort();
      }
    }
    return {
      operation: operation ? { ...structuredClone(operation.status), observedAt: Date.now() } : undefined,
      cancellationAccepted,
    };
  }

  run(
    request: MaterializeDirectoryLaunchpadRequest,
    sourceInstanceId: string | undefined,
    work: (operation: LaunchpadCreationOperation) => Promise<MaterializeDirectoryLaunchpadResponse>,
  ): Promise<MaterializeDirectoryLaunchpadResponse> {
    this.prune();
    const key = this.key(request.operationId!, sourceInstanceId);
    const existing = this.operations.get(key);
    if (existing?.promise) {
      if (existing.status.directoryKey !== request.directoryKey) {
        return Promise.reject(new Error("This startup operation already belongs to another project."));
      }
      return existing.promise;
    }
    const operation = new LaunchpadCreationOperation(request);
    const receipt = Promise.withResolvers<MaterializeDirectoryLaunchpadResponse>();
    // Input preparation may re-enter the owner synchronously. Publish the
    // shared promise before invoking any startup work.
    operation.promise = receipt.promise;
    this.operations.set(key, operation);
    if (this.cancelledBeforeStart.delete(key)) operation.controller.abort();
    const startup = (async () => {
      try {
        operation.check();
        const result = await work(operation);
        operation.complete(result);
        return result;
      } catch (error) {
        operation.fail(error);
        throw error;
      } finally {
        this.finishedOperations.set(key, this.elapsedNow());
      }
    })();
    void startup.then(receipt.resolve, receipt.reject);
    return receipt.promise;
  }
}
