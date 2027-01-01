import { isAcpBackendId } from "@pwragent/shared/contracts/navigation";
import {
  type AcpBackendId,
  type AppServerThreadMessageOrigin,
  type AppServerTurnInputItem,
} from "@pwragent/shared/contracts/normalized-app-server";
import { NATIVE_REVIEW_STEER_REFUSAL, type SteerTurnRequest } from "@pwragent/shared/contracts/agent";
import type { ThreadSteeringSubmission } from "./thread-steering-lifecycle";
import { ThreadTurnQueueDispatchBusy, ThreadTurnQueueDispatchDeferred } from "./thread-turn-queue";

type ProviderSteerResult = { threadId: string; turnId: string };

export type PreparedAcpSteer = {
  submit(): Promise<{ delivery: "currentTurn" | "nextTurn" }>;
  bindCurrentTurn(): void;
  forget(): void;
};

export type PreparedCodexSteer = {
  submit(): Promise<ProviderSteerResult>;
  retain(result: ProviderSteerResult): Promise<void>;
  recordCompactTurn?(): void;
  forget(): void;
};

export type PreparedCodexSteerPorts = Pick<PreparedCodexSteer, "submit">
  & Partial<Pick<PreparedCodexSteer, "retain" | "forget" | "recordCompactTurn">>;

/** A FIFO dispatch must restore its existing members instead of enqueueing a copy. */
export class CompactTurnSteerDeferred extends Error {
  constructor(message = "Cannot steer a compact turn") {
    super(message);
  }
}

export interface ThreadSteerSubmissionHost {
  isSteerTargetCompacting?(request: SteerTurnRequest): boolean;
  isQueueDispatch?(request: SteerTurnRequest): boolean;
  assertUnlocked(request: SteerTurnRequest): Promise<void>;
  isRestartGateClosed(): boolean;
  isReviewAutoFixActive?(request: SteerTurnRequest): boolean;
  canDeferForQuota?(request: SteerTurnRequest): boolean;
  isQuotaHeld?(request: SteerTurnRequest): boolean;
  queue(request: SteerTurnRequest, origin: AppServerThreadMessageOrigin | undefined, queueOrigin: "messaging" | "manual", compact?: boolean):
    Promise<{ id: string; createdAt: number }>;
  reviewMode(request: SteerTurnRequest): "native" | "managed" | undefined;
  prepareInput(request: SteerTurnRequest): Promise<AppServerTurnInputItem[]>;
  steerClaude(request: SteerTurnRequest, input: AppServerTurnInputItem[], origin?: AppServerThreadMessageOrigin):
    Promise<ProviderSteerResult & { messageId: string }>;
  retainClaude(request: SteerTurnRequest, messageId: string, origin?: AppServerThreadMessageOrigin): Promise<void>;
  prepareAcp(request: SteerTurnRequest & { backend: AcpBackendId }, input: AppServerTurnInputItem[], origin?: AppServerThreadMessageOrigin):
    Promise<PreparedAcpSteer>;
  prepareCodex(request: SteerTurnRequest, input: AppServerTurnInputItem[], origin?: AppServerThreadMessageOrigin):
    Promise<PreparedCodexSteer>;
}

export type ThreadSteerSubmissionPorts = Pick<ThreadSteerSubmissionHost, "assertUnlocked" | "prepareInput">
  & Partial<Omit<ThreadSteerSubmissionHost, "assertUnlocked" | "prepareInput" | "prepareCodex">>
  & { prepareCodex?(request: SteerTurnRequest, input: AppServerTurnInputItem[], origin?: AppServerThreadMessageOrigin):
    Promise<PreparedCodexSteerPorts> };

/** Submission rules; the steering lifecycle remains the sole request authority. */
export class ThreadSteerSubmissionLifecycle {
  constructor(private readonly host: ThreadSteerSubmissionPorts) {}

  async submit(request: SteerTurnRequest, origin?: AppServerThreadMessageOrigin): Promise<ThreadSteeringSubmission> {
    // Refuse before any attachment is copied into private storage.
    if (request.delivery === "now" && request.backend !== "claude") {
      throw new Error("This backend cannot interrupt a running response. Steer or queue the message instead.");
    }
    await this.host.assertUnlocked(request);
    if (this.host.canDeferForQuota?.(request) && this.host.isQuotaHeld?.(request)) {
      return await this.defer(request, origin);
    }
    // The restart notice itself must still be able to reach the running turn.
    const restarting = this.host.isRestartGateClosed?.() && origin;
    if (origin?.systemReason !== "app-restart" && (restarting || this.host.isReviewAutoFixActive?.(request))) {
      return await this.defer(request, origin);
    }
    if (this.host.reviewMode?.(request) === "native") {
      throw new Error(NATIVE_REVIEW_STEER_REFUSAL);
    }
    // The monitor enters "steering" before submitting the compact command itself.
    if (origin?.systemReason !== "auto-compaction" && this.host.isSteerTargetCompacting?.(request)) {
      return this.deferCompactSteer(request, origin);
    }
    const input = await this.host.prepareInput(request);
    if (request.backend === "claude") {
      if (!this.host.steerClaude || !this.host.retainClaude) throw new Error("This host cannot steer Claude");
      let result: ProviderSteerResult & { messageId: string };
      try {
        result = await this.host.steerClaude(request, input, origin);
      } catch (error) {
        if (error instanceof CompactTurnSteerDeferred) return this.deferCompactSteer(request, origin);
        throw error;
      }
      return {
        response: { backend: "claude", threadId: result.threadId, turnId: result.turnId, disposition: "steered" },
        complete: () => this.host.retainClaude!(request, result.messageId, origin),
      };
    }
    if (isAcpBackendId(request.backend)) {
      if (!this.host.prepareAcp) throw new Error("This host cannot steer ACP");
      const prepared = await this.host.prepareAcp({ ...request, backend: request.backend }, input, origin);
      let result: Awaited<ReturnType<PreparedAcpSteer["submit"]>>;
      try {
        result = await prepared.submit();
      } catch (error) {
        prepared.forget();
        if (error instanceof CompactTurnSteerDeferred) return this.deferCompactSteer(request, origin);
        if (error instanceof ThreadTurnQueueDispatchDeferred && this.host.canDeferForQuota?.(request)) {
          return await this.defer(request, origin);
        }
        throw error;
      }
      // A next-turn steer has no turn id yet. Its unbound context is claimed
      // by the next turn/started or matching user item, never the finished turn.
      return {
        response: { backend: request.backend, threadId: request.threadId, turnId: request.expectedTurnId,
          disposition: result.delivery === "nextTurn" ? "queued" : "steered" },
        ...(result.delivery === "currentTurn" ? { complete: async () => { prepared.bindCurrentTurn(); } } : {}),
      };
    }
    if (!this.host.prepareCodex) throw new Error("This host cannot steer Codex");
    const prepared = await this.host.prepareCodex(request, input, origin);
    let result: ProviderSteerResult;
    try {
      result = await prepared.submit();
    } catch (error) {
      prepared.forget?.();
      if (error instanceof CompactTurnSteerDeferred) return this.deferCompactSteer(request, origin);
      // The provider can learn the turn kind before the owner sees its events.
      if (error instanceof Error && /^(?:json-rpc error \(-32600\): )?cannot steer a compact turn(?:$|:)/i.test(error.message)) {
        prepared.recordCompactTurn?.();
        return this.deferCompactSteer(request, origin);
      }
      throw error;
    }
    return { response: { backend: request.backend, ...result, disposition: "steered" },
      ...(prepared.retain ? { complete: () => prepared.retain!(result) } : {}) };
  }

  private async deferCompactSteer(request: SteerTurnRequest, origin?: AppServerThreadMessageOrigin): Promise<ThreadSteeringSubmission> {
    if (this.host.isQueueDispatch?.(request) || origin?.systemReason === "app-restart") {
      throw new CompactTurnSteerDeferred();
    }
    return this.defer(request, origin, true);
  }

  private async defer(request: SteerTurnRequest, origin?: AppServerThreadMessageOrigin, compact = false): Promise<ThreadSteeringSubmission> {
    if (origin?.systemReason === "auto-compaction") {
      // The compaction monitor owns the retry after the active turn ends.
      return { response: { backend: request.backend, threadId: request.threadId, turnId: request.expectedTurnId,
        disposition: "held" } };
    }
    if (this.host.isQueueDispatch?.(request)) throw new ThreadTurnQueueDispatchBusy("Dispatch suspended");
    if (origin?.systemReason === "monitor-job-suggestion") {
      // Advice about this turn's polling. Queued, it would start or join a
      // later turn and bring no contact to it, so it is dropped instead.
      return { response: { backend: request.backend, threadId: request.threadId, turnId: request.expectedTurnId,
        disposition: "held" } };
    }
    if (!this.host.queue) throw new Error("This host cannot defer steering");
    const entry = await this.host.queue(request, origin, origin?.kind === "messaging" ? "messaging" : "manual", compact);
    return { response: { backend: request.backend, threadId: request.threadId, turnId: request.expectedTurnId,
      disposition: "queued", queueEntryId: entry.id, queueEntryCreatedAt: entry.createdAt } };
  }
}
