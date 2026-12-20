import { ThreadTurnQueueDispatchDeferred } from "./thread-turn-queue";
import { randomUUID } from "node:crypto";
import { canonicalServiceTier } from "@pwragent/shared/model-option-selections";
import type { FactoryModel, ModelFailure, ModelRefusal, TurnRouteDecision } from "@pwragent/shared/turn-routing";

// Only provider adapters can attest a refusal before work started. Never
// classify an arbitrary exception, failed turn, or guest result as replayable.
export class ModelStartRefused extends Error {
  constructor(readonly reason: ModelRefusal) {
    super("The provider refused the model before starting the turn.");
  }
}

// A competing turn prevents submission on this worker. It does not
// authorize either another fallback or a new worker.
export class ModelWorkerBusy extends Error {}

function identity(target: FactoryModel) {
  return JSON.stringify([target.backend, target.model, target.reasoningEffort, canonicalServiceTier(target.serviceTier), target.fastMode]);
}

/** One live owner admission. Never restore replay authority from a receipt. */
export class OrderedModelDispatch {
  private readonly id = randomUUID();
  private readonly failures: ModelFailure[] = [];
  private readonly visited = new Set<string>();
  private candidates?: FactoryModel[];
  private current?: TurnRouteDecision;
  private previous?: TurnRouteDecision;
  private signal?: AbortSignal;
  private active = false;
  private closed = false;
  next = 0;

  matches(members?: FactoryModel[]) {
    return !this.candidates || (members?.length === this.candidates.length
      && members.every((member, i) => identity(member) === identity(this.candidates![i]!)));
  }

  tried(target: TurnRouteDecision["effective"]) {
    return !!target.model && this.visited.has(identity({ ...target, model: target.model }));
  }

  admit(decision: TurnRouteDecision) {
    this.signal?.throwIfAborted();
    const trace = decision.trace;
    if (!trace || (!this.candidates && !trace.candidates)) return;
    // Inspection and redelivery expose the last decision. Carry the earlier
    // exclusions forward without revisiting them in the current catalog.
    if (this.previous?.trace?.skipped.length) {
      trace.skipped = [...this.previous.trace.skipped, ...trace.skipped];
    }
    this.previous = undefined;
    trace.dispatchId = this.id;
    if (this.failures.length) trace.failures = [...this.failures];
    if (decision.diagnostics.length) {
      if (this.failures.length) trace.stopped = "blocked";
      this.current = undefined;
      return;
    }
    if (this.closed || trace.chosenIndex === undefined || trace.chosenIndex < this.next
      || !decision.effective.model || this.tried(decision.effective) || !this.matches(trace.candidates)) {
      throw Error("Model selection changed during dispatch.");
    }
    this.candidates ??= trace.candidates;
    this.current = decision;
  }

  async run<T>(start: (retry: boolean) => Promise<T>, signal: AbortSignal | undefined,
    stop: (decision: TurnRouteDecision) => void): Promise<T> {
    if (this.active || this.closed) throw Error("Model dispatch already claimed.");
    this.active = true;
    this.signal = signal;
    try {
      for (;;) {
        try {
          signal?.throwIfAborted();
          return await start(this.next !== 0);
        } catch (error) {
          const decision = this.current;
          const trace = decision?.trace;
          const index = trace?.chosenIndex;
          if (!decision || !trace || index === undefined || !decision.effective.model || !this.candidates) {
            // The next authorization or catalog read failed before a fresh
            // admission. Retain the original refusal without exposing errors.
            if (this.previous?.trace) {
              stop({ ...this.previous, trace: { ...this.previous.trace, failures: [...this.failures],
                stopped: signal?.aborted ? "cancelled" : "blocked" } });
            }
            throw error;
          }
          if (error instanceof ModelWorkerBusy && !signal?.aborted) {
            stop({ ...decision, trace: { ...trace, stopped: "blocked" } });
            throw error;
          }
          const { backend, model, reasoningEffort, serviceTier, fastMode } = decision.effective;
          const target = { backend, model, reasoningEffort, serviceTier, fastMode };
          const reason = signal?.aborted ? "cancelled" : error instanceof ModelStartRefused ? error.reason
            : backend.startsWith("acp:") && error instanceof ThreadTurnQueueDispatchDeferred ? "rate_limited" : "unconfirmed";
          this.failures.push({ index, target, reason });
          this.visited.add(identity(target));
          this.previous = decision;
          this.next = index + 1;
          this.current = undefined;
          if (reason !== "cancelled" && reason !== "unconfirmed" && this.next < this.candidates.length) continue;
          stop({ ...decision, trace: { ...trace, failures: [...this.failures],
            stopped: reason === "cancelled" || reason === "unconfirmed" ? reason : "exhausted" } });
          signal?.throwIfAborted();
          throw error;
        }
      }
    } finally {
      this.signal = undefined;
      this.closed = true;
    }
  }
}
