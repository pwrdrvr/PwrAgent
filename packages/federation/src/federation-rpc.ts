import { randomUUID } from "node:crypto";
import type {
  FederationErrorEnvelope,
  FederationInstanceId,
  FederationNotificationEnvelope,
  FederationProtocolEnvelope,
  FederationRequestEnvelope,
  FederationResponseEnvelope,
  FederationServiceDataEnvelope,
} from "@pwragent/shared/contracts/federation";
import type { ServiceStreamData } from "@pwragent/shared/contracts/federation-services";
import { FEDERATION_PROTOCOL_VERSION } from "@pwragent/shared/contracts/federation";
import { serviceDataEnvelope } from "./federation-service-envelope";
import type { FederationEnvelopeSendCallbacks } from "./federation-outbound-queue";

type RequestWaiter = {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  cleanup: () => void;
};

type PendingRequest = {
  id: string;
  method: string;
  singleFlightKey?: string;
  /** Relative wire timeout (ms) started only once dispatched onto the wire. */
  relativeTimeoutMs?: number;
  /** Caller-supplied absolute wall-clock deadline (ms). */
  explicitDeadlineAt?: number;
  dispatched: boolean;
  timer?: ReturnType<typeof setTimeout>;
  waiters: Set<RequestWaiter>;
};

export type FederationRpcRequestOptions = {
  /** Local demand cancellation. Never serialized into a peer envelope. */
  signal?: AbortSignal;
  /**
   * Absolute wall-clock deadline shared by every RPC attempt in one logical
   * operation. This prevents compatibility fallbacks from restarting a full
   * timeout after the first request consumes most of the caller's budget.
   */
  deadlineAt?: number;
  /**
   * Owner-side requester identity used to bind retained cursors. This is
   * injected from the authenticated request envelope and is never serialized
   * from a client-supplied RPC option.
   */
  requesterInstanceId?: FederationInstanceId;
};

export function hasFederationErrorCode(
  error: unknown,
  code: string,
): boolean {
  return (
    typeof error === "object"
    && error !== null
    && "code" in error
    && error.code === code
  );
}

export class FederationRpcEndpoint {
  private readonly pending = new Map<string, PendingRequest>();
  private readonly singleFlight = new Map<string, PendingRequest>();
  private readonly notificationPrefix = `federation-notification:${randomUUID()}:`;
  private notificationCount = 0;

  constructor(
    private readonly options: {
      localInstanceId: FederationInstanceId;
      remoteInstanceId: FederationInstanceId;
      sendEnvelope: (
        envelope: FederationProtocolEnvelope,
        callbacks?: FederationEnvelopeSendCallbacks,
      ) => void;
      /** Drop an unsent envelope from the local outbound send queue when callers give up. */
      cancelEnvelope?: (envelopeId: string) => boolean;
      /** One-way path that may wait for transport capacity. Defaults to `sendEnvelope`. */
      sendOneWay?: (
        envelope: FederationNotificationEnvelope | FederationServiceDataEnvelope,
      ) => void | Promise<void>;
      now?: () => number;
      defaultTimeoutMs?: number;
    },
  ) {}

  request<Result = unknown>(params: {
    method: string;
    params: unknown;
    /** null keeps the request open until a response, abort, or peer disconnect. */
    timeoutMs?: number | null;
    deadlineAt?: number;
    signal?: AbortSignal;
    /**
     * Coalesce concurrent requests with the same key on this peer endpoint.
     * While a request for this key is still queued or awaiting its response,
     * later callers join it instead of sending another envelope.
     */
    singleFlightKey?: string;
  }): Promise<Result> {
    if (params.signal?.aborted) return Promise.reject(params.signal.reason);
    const now = this.now();

    if (params.singleFlightKey !== undefined) {
      const existing = this.singleFlight.get(params.singleFlightKey);
      if (existing && this.pending.get(existing.id) === existing) {
        if (params.timeoutMs !== null && params.deadlineAt !== undefined && params.deadlineAt <= now) {
          return Promise.reject(
            new Error(`Federation request timed out: ${params.method}`),
          );
        }
        return this.attachWaiter<Result>(existing, {
          signal: params.signal,
          deadlineAt: params.timeoutMs === null ? undefined : params.deadlineAt,
        });
      }
    }

    const id = `federation-request:${randomUUID()}`;
    const explicitDeadlineAt = params.timeoutMs === null ? undefined : params.deadlineAt;
    const relativeTimeoutMs = params.timeoutMs === null || explicitDeadlineAt !== undefined
      ? undefined
      : params.timeoutMs ?? this.options.defaultTimeoutMs ?? 30_000;
    const initialDeadlineAt = explicitDeadlineAt !== undefined
      ? explicitDeadlineAt
      : relativeTimeoutMs !== undefined
        ? now + relativeTimeoutMs
        : undefined;

    if (explicitDeadlineAt !== undefined && explicitDeadlineAt <= now) {
      return Promise.reject(
        new Error(`Federation request timed out: ${params.method}`),
      );
    }
    if (relativeTimeoutMs !== undefined && relativeTimeoutMs <= 0) {
      return Promise.reject(
        new Error(`Federation request timed out: ${params.method}`),
      );
    }

    const envelope: FederationRequestEnvelope = {
      id,
      kind: "request",
      method: params.method,
      params: params.params,
      protocolVersion: FEDERATION_PROTOCOL_VERSION,
      sourceInstanceId: this.options.localInstanceId,
      targetInstanceId: this.options.remoteInstanceId,
      createdAt: now,
      ...(initialDeadlineAt === undefined ? {} : { deadlineAt: initialDeadlineAt }),
    };

    const entry: PendingRequest = {
      id,
      method: params.method,
      singleFlightKey: params.singleFlightKey,
      relativeTimeoutMs,
      explicitDeadlineAt,
      dispatched: false,
      waiters: new Set(),
    };
    this.pending.set(id, entry);
    if (params.singleFlightKey !== undefined) {
      this.singleFlight.set(params.singleFlightKey, entry);
    }

    const promise = this.attachWaiter<Result>(entry, {
      signal: params.signal,
    });

    // An explicit wall-clock deadline bounds the whole operation including
    // queue wait; if it expires while still queued, the unsent envelope is
    // cancelled from the local send queue.
    if (explicitDeadlineAt !== undefined) {
      this.armTimer(entry, Math.max(0, explicitDeadlineAt - now));
    }

    let queued = false;
    try {
      this.options.sendEnvelope(envelope, {
        onQueued: () => {
          queued = true;
        },
        beforeWrite: (outbound) => {
          if (this.pending.get(id) !== entry) {
            return undefined;
          }
          const writeNow = this.now();
          if (entry.explicitDeadlineAt !== undefined && entry.explicitDeadlineAt <= writeNow) {
            this.timeoutPending(entry);
            return undefined;
          }
          if (entry.relativeTimeoutMs !== undefined && outbound.kind === "request") {
            return {
              ...outbound,
              deadlineAt: writeNow + entry.relativeTimeoutMs,
            };
          }
          return outbound;
        },
        onDispatched: () => {
          entry.dispatched = true;
          if (this.pending.get(id) === entry && entry.relativeTimeoutMs !== undefined) {
            this.armTimer(entry, entry.relativeTimeoutMs);
          }
        },
        onSendError: (error) => {
          this.failPending(entry, error);
        },
      });
    } catch (error) {
      this.failPending(
        entry,
        error instanceof Error ? error : new Error(String(error)),
      );
      return promise;
    }

    // Legacy transports neither call `onQueued` nor `onDispatched`; treat
    // those as dispatched immediately so relative timeouts still run.
    if (!queued && !entry.dispatched) {
      entry.dispatched = true;
      if (this.pending.get(id) === entry && entry.relativeTimeoutMs !== undefined) {
        this.armTimer(entry, entry.relativeTimeoutMs);
      }
    }
    return promise;
  }

  /**
   * Detach a single-flight key after a mutation so subsequent reads observe
   * post-mutation state while existing waiters still receive their response.
   */
  invalidateSingleFlight(key: string): void {
    this.singleFlight.delete(key);
  }

  /** One-way message to the remote instance. A returned promise is transport backpressure. */
  notify(method: string, params: unknown): void | Promise<void> {
    const envelope: FederationNotificationEnvelope = {
      id: `${this.notificationPrefix}${(this.notificationCount += 1)}`,
      kind: "notification",
      method,
      params,
      protocolVersion: FEDERATION_PROTOCOL_VERSION,
      sourceInstanceId: this.options.localInstanceId,
      targetInstanceId: this.options.remoteInstanceId,
      createdAt: this.now(),
    };
    if (this.options.sendOneWay) {
      return this.options.sendOneWay(envelope);
    }
    this.options.sendEnvelope(envelope);
  }

  /** One binary service stream frame. A returned promise is transport backpressure. */
  sendServiceData(frame: ServiceStreamData): void | Promise<void> {
    const envelope = serviceDataEnvelope(frame, {
      id: `${this.notificationPrefix}${(this.notificationCount += 1)}`,
      sourceInstanceId: this.options.localInstanceId,
      targetInstanceId: this.options.remoteInstanceId,
      createdAt: this.now(),
    });
    if (this.options.sendOneWay) {
      return this.options.sendOneWay(envelope);
    }
    this.options.sendEnvelope(envelope);
  }

  receiveEnvelope(envelope: FederationProtocolEnvelope): boolean {
    if (envelope.kind === "response") {
      return this.resolveResponse(envelope);
    }
    if (envelope.kind === "error") {
      return this.rejectError(envelope);
    }
    return false;
  }

  rejectAll(error: Error): void {
    for (const entry of [...this.pending.values()]) {
      this.detachPending(entry, true);
      this.rejectWaiters(entry, error);
    }
  }

  private attachWaiter<Result>(
    entry: PendingRequest,
    options: { signal?: AbortSignal; deadlineAt?: number },
  ): Promise<Result> {
    return new Promise<Result>((resolve, reject) => {
      let settled = false;
      let waiterTimer: ReturnType<typeof setTimeout> | undefined;
      const cleanup = (): void => {
        if (waiterTimer !== undefined) {
          clearTimeout(waiterTimer);
          waiterTimer = undefined;
        }
        options.signal?.removeEventListener("abort", onAbort);
      };
      const removeWaiterAndReject = (error: Error): void => {
        if (settled) return;
        settled = true;
        cleanup();
        entry.waiters.delete(waiter);
        if (entry.waiters.size === 0 && this.pending.get(entry.id) === entry) {
          // If the envelope is still queued locally (not yet on the wire), drop
          // it from the send queue now. If a single-flight request is ALREADY
          // on the wire, keep tracking it until its response or disconnect so a
          // later caller for the same key joins the in-flight wire request
          // instead of issuing a duplicate.
          if (!entry.dispatched || entry.singleFlightKey === undefined) {
            this.detachPending(entry, true);
          }
        }
        reject(error);
      };
      const onAbort = (): void => {
        const reason = options.signal?.reason;
        removeWaiterAndReject(
          reason instanceof Error
            ? reason
            : reason !== undefined
              ? reason as Error
              : new Error("Federation request cancelled."),
        );
      };
      const waiter: RequestWaiter = {
        resolve: (value) => {
          if (settled) return;
          settled = true;
          cleanup();
          resolve(value as Result);
        },
        reject: (error) => {
          if (settled) return;
          settled = true;
          cleanup();
          reject(error);
        },
        cleanup,
      };
      entry.waiters.add(waiter);
      options.signal?.addEventListener("abort", onAbort, { once: true });
      if (options.deadlineAt !== undefined) {
        const delayMs = Math.max(0, options.deadlineAt - this.now());
        waiterTimer = setTimeout(() => {
          removeWaiterAndReject(
            new Error(`Federation request timed out: ${entry.method}`),
          );
        }, delayMs);
        if (waiterTimer.unref) waiterTimer.unref();
      }
    });
  }

  private armTimer(entry: PendingRequest, timeoutMs: number): void {
    if (entry.timer !== undefined || this.pending.get(entry.id) !== entry) {
      return;
    }
    const timer = setTimeout(() => {
      this.timeoutPending(entry);
    }, Math.max(0, timeoutMs));
    if (timer.unref) timer.unref();
    entry.timer = timer;
  }

  private detachPending(entry: PendingRequest, cancelQueued: boolean): void {
    if (entry.timer !== undefined) {
      clearTimeout(entry.timer);
      entry.timer = undefined;
    }
    if (this.pending.get(entry.id) === entry) {
      this.pending.delete(entry.id);
    }
    if (
      entry.singleFlightKey !== undefined
      && this.singleFlight.get(entry.singleFlightKey) === entry
    ) {
      this.singleFlight.delete(entry.singleFlightKey);
    }
    if (cancelQueued && !entry.dispatched) {
      this.options.cancelEnvelope?.(entry.id);
    }
  }

  private rejectWaiters(entry: PendingRequest, error: Error): void {
    const waiters = [...entry.waiters];
    entry.waiters.clear();
    for (const waiter of waiters) {
      waiter.reject(error);
    }
  }

  private timeoutPending(entry: PendingRequest): void {
    if (this.pending.get(entry.id) !== entry) return;
    this.detachPending(entry, true);
    this.rejectWaiters(entry, new Error(`Federation request timed out: ${entry.method}`));
  }

  private failPending(entry: PendingRequest, error: Error): void {
    if (this.pending.get(entry.id) !== entry) return;
    this.detachPending(entry, true);
    this.rejectWaiters(entry, error);
  }

  private resolveResponse(envelope: FederationResponseEnvelope): boolean {
    const pending = this.pending.get(envelope.requestId);
    if (!pending) return false;
    this.detachPending(pending, false);
    const waiters = [...pending.waiters];
    pending.waiters.clear();
    for (const waiter of waiters) {
      waiter.resolve(envelope.result);
    }
    return true;
  }

  private rejectError(envelope: FederationErrorEnvelope): boolean {
    if (!envelope.requestId) return false;
    const pending = this.pending.get(envelope.requestId);
    if (!pending) return false;
    this.detachPending(pending, false);
    // Keep the remote's human-readable message; the bare code alone is
    // what surfaces in settings and toasts otherwise. The code stays
    // available on the error for programmatic callers.
    const message =
      envelope.error.message && envelope.error.message !== envelope.error.code
        ? `${envelope.error.code}: ${envelope.error.message}`
        : envelope.error.code;
    const error = new Error(message) as Error & { code?: string };
    error.code = envelope.error.code;
    this.rejectWaiters(pending, error);
    return true;
  }

  private now(): number {
    return this.options.now?.() ?? Date.now();
  }
}
