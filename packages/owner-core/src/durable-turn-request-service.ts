import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import {
  canonicalDurableTurnRequest,
  canonicalDurableSteerRequest,
} from "@pwragent/shared/durable-turn-request";
import {
  DURABLE_TURN_REQUEST_RETENTION_MS,
  FACTORY_BUILDER_ISOLATION,
  type DurableTurnPayload,
  type DurableTurnReceipt,
  type GetDurableTurnRequest,
  type SubmitDurableTurnRequest,
  type DurableSteerPayload,
  type DurableSteerReceipt,
  type SubmitDurableSteerRequest,
  DurableTurnRequestError,
} from "@pwragent/shared/contracts/durable-turn-requests";
import { type StartTurnResponse, type ControlActiveTurnResponse } from "@pwragent/shared/contracts/agent";
import type { DurableTurnRequestStorage } from "./durable-turn-request-storage";

export { DurableTurnRequestError } from "@pwragent/shared/contracts/durable-turn-requests";

export type DurableTurnPayloadFieldPolicy = "allow";

/**
 * Exhaustive allowlist policy for `DurableTurnPayload` fields. Adding a new
 * field to `StartTurnRequest` or `DurableTurnPayload` fails typecheck until
 * explicitly classified here.
 */
export const DURABLE_TURN_PAYLOAD_POLICY = {
  backend: "allow",
  threadId: "allow",
  input: "allow",
  clientUserMessageId: "allow",
  executionMode: "allow",
  approvalPolicy: "allow",
  sandbox: "allow",
  model: "allow",
  collaborationMode: "allow",
  serviceTier: "allow",
  reasoningEffort: "allow",
  reasoningSummary: "allow",
  fastMode: "allow",
  reviewFix: "allow",
  acpRuntime: "allow",
  messageOrigin: "allow",
  delivery: "allow",
  boundedStart: "allow",
  factoryBuilderIsolation: "allow",
} as const satisfies Record<keyof DurableTurnPayload, DurableTurnPayloadFieldPolicy>;

/**
 * Exhaustive allowlist policy for `DurableSteerPayload` fields.
 */
export const DURABLE_STEER_PAYLOAD_POLICY = {
  backend: "allow",
  threadId: "allow",
  input: "allow",
  expectedTurnId: "allow",
} as const satisfies Record<keyof DurableSteerPayload, DurableTurnPayloadFieldPolicy>;

const ALLOWED_DURABLE_TURN_KEYS: ReadonlySet<string> = new Set(
  Object.keys(DURABLE_TURN_PAYLOAD_POLICY),
);
const ALLOWED_DURABLE_STEER_KEYS: ReadonlySet<string> = new Set(
  Object.keys(DURABLE_STEER_PAYLOAD_POLICY),
);

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const STALE_DISPATCH_MS = 5 * 60_000;
type Guard = { check(attached?: boolean): void; requireAttachments: boolean };
type Receipt = DurableTurnReceipt | DurableSteerReceipt;

/** Owner-side inbox. No network/provider call runs inside a SQLite transaction.
 * A durable claim precedes the nontransactional dispatch; claims are never
 * reclaimed for automatic dispatch because provider acceptance is ambiguous.
 */
export class DurableTurnRequestService {
  constructor(private readonly options: {
    storage: DurableTurnRequestStorage;
    ownerInstanceId: string;
    queueEntryId?: (scope: string, requestId: string) => string;
    authorize: (scope: string, request: GetDurableTurnRequest) => Promise<void>;
    /** Refuse work before claiming it, while preserving the outcome of completed replays. */
    admitTurn?: (request: DurableTurnPayload, scope: string) => Promise<void>;
    /** Refuse steer work before claiming it, while preserving completed replays. */
    admitSteer?: (request: DurableSteerPayload, scope: string) => Promise<void>;
    dispatch: (request: DurableTurnPayload & { queueEntryId: string }, scope: string) => Promise<StartTurnResponse>;
    onTurnAccepted?: (scope: string, response: StartTurnResponse) => void;
    steer?: (request: DurableSteerPayload & { requestId: string }, scope: string) => Promise<ControlActiveTurnResponse>;
    isQueued?: (receipt: DurableTurnReceipt) => Promise<boolean>;
    now?: () => number;
    maxPerCaller?: number;
    maxTotal?: number;
  }) {}

  async submit(scope: string, submission: SubmitDurableTurnRequest, nativePayloadHash?: string, guard?: Guard): Promise<DurableTurnReceipt> {
    if (nativePayloadHash !== undefined && !/^[0-9a-f]{64}$/.test(nativePayloadHash)) this.fail("request_invalid");
    return this.submitOperation(scope, submission, "startTurn", nativePayloadHash, guard) as Promise<DurableTurnReceipt>;
  }

  async submitSteer(scope: string, submission: SubmitDurableSteerRequest): Promise<DurableSteerReceipt> {
    if (!this.options.steer) this.fail("request_unsupported");
    return this.submitOperation(this.steerScope(scope), submission, "steerTurn") as Promise<DurableSteerReceipt>;
  }

  private async submitOperation(
    scope: string,
    submission: SubmitDurableTurnRequest | SubmitDurableSteerRequest,
    operation: "startTurn" | "steerTurn",
    nativePayloadHash?: string,
    guard?: Guard,
  ): Promise<Receipt> {
    this.validateScope(scope);
    if (!submission || typeof submission !== "object") this.fail("request_invalid");
    const { clientRequest, request } = submission;
    if (!clientRequest || clientRequest.version !== 1 || !UUID.test(clientRequest.id)
      || !Number.isSafeInteger(clientRequest.createdAt)
      || !/^[0-9a-f]{64}$/.test(clientRequest.payloadHash)) this.fail("request_invalid");
    if (!request || typeof request.backend !== "string" || !request.backend || request.backend.length > 128
      || typeof request.threadId !== "string" || !request.threadId
      || request.threadId.length > 512 || !Array.isArray(request.input)
      || "queueEntryId" in request || "federationTarget" in request
      || request.input.some((item) => !item || typeof item !== "object" || item.type === ("federationBlob" as string))) this.fail("request_invalid");
    const allowed = operation === "steerTurn"
      ? ALLOWED_DURABLE_STEER_KEYS
      : ALLOWED_DURABLE_TURN_KEYS;
    if (Object.keys(request).some((key) => !allowed.has(key))
      || ("delivery" in request && request.delivery !== undefined && request.delivery !== "new_turn" && request.delivery !== "steer")
      || ("reviewFix" in request && request.reviewFix !== undefined && typeof request.reviewFix !== "boolean")
      || ("clientUserMessageId" in request && request.clientUserMessageId !== undefined
        && (typeof request.clientUserMessageId !== "string" || !request.clientUserMessageId || request.clientUserMessageId.length > 512))) this.fail("request_invalid");
    if (operation === "steerTurn" && (!("expectedTurnId" in request)
      || typeof request.expectedTurnId !== "string" || !request.expectedTurnId
      || request.expectedTurnId.length > 512 || request.input.length === 0)) this.fail("request_invalid");
    await this.options.authorize(operation === "steerTurn" ? this.originalScope(scope) : scope, { id: clientRequest.id, backend: request.backend, threadId: request.threadId });
    const now = this.now();
    const expiresAt = clientRequest.createdAt + DURABLE_TURN_REQUEST_RETENTION_MS;
    if (expiresAt <= now) this.fail("request_expired");
    if (clientRequest.createdAt > now + 5 * 60_000) this.fail("request_invalid");
    const boundedStart = "boundedStart" in request ? request.boundedStart : undefined;
    if ("factoryBuilderIsolation" in request
        && (request.factoryBuilderIsolation !== FACTORY_BUILDER_ISOLATION || !boundedStart)) this.fail("request_invalid");
    if (boundedStart !== undefined && (!boundedStart || !Number.isSafeInteger(boundedStart.before)
        || boundedStart.before <= clientRequest.createdAt || boundedStart.before > expiresAt
        || typeof boundedStart.worktreePath !== "string" || !boundedStart.worktreePath
        || boundedStart.worktreePath.length > 4096
        || typeof boundedStart.repository !== "string" || !/^[a-z0-9-]{1,39}\/[a-z0-9_.-]{1,100}$/.test(boundedStart.repository))) this.fail("request_invalid");
    let canonical: string;
    try {
      canonical = operation === "steerTurn"
        ? canonicalDurableSteerRequest(this.options.ownerInstanceId, submission as SubmitDurableSteerRequest)
        : canonicalDurableTurnRequest(this.options.ownerInstanceId, submission as SubmitDurableTurnRequest);
    }
    catch { return this.fail("request_invalid"); }
    if (Buffer.byteLength(canonical, "utf8") > 64 * 1024) this.fail("request_too_large");
    if (createHash("sha256").update(canonical).digest("hex") !== clientRequest.payloadHash) this.fail("request_hash_mismatch");

    const replay = this.read(scope, clientRequest.id);
    guard?.check(replay?.requiresBlobGrant);
    if (replay) {
      if (replay.payloadHash !== clientRequest.payloadHash) this.fail("request_conflict");
      if (replay.state !== "accepted" || replay.result) return this.reconcile(scope, replay);
    }

    if (boundedStart && boundedStart.before <= this.now()) this.fail("request_expired");
    if (operation === "startTurn" && this.options.admitTurn) {
      await this.options.admitTurn(request as DurableTurnPayload, scope);
    }
    if (operation === "steerTurn" && this.options.admitSteer) {
      await this.options.admitSteer(request as DurableSteerPayload, this.originalScope(scope));
    }

    const admitted = this.transaction(() => {
      const admitNow = this.now();
      const existing = this.read(scope, clientRequest.id);
      guard?.check(existing?.requiresBlobGrant);
      if (existing) {
        if (existing.payloadHash !== clientRequest.payloadHash) this.fail("request_conflict");
        if (
          existing.state === "accepted"
          && !existing.result
          && (existing.expiresAt <= admitNow || expiresAt <= admitNow || (boundedStart && boundedStart.before <= admitNow))
        ) {
          this.fail("request_expired");
        }
        return existing;
      }
      if (expiresAt <= admitNow || (boundedStart && boundedStart.before <= admitNow)) {
        this.fail("request_expired");
      }
      // Prune only expired records. Never evict a still-valid deduplication key.
      this.options.storage.pruneExpired(admitNow);
      const total = this.options.storage.count();
      const caller = this.options.storage.count(scope);
      if (total >= (this.options.maxTotal ?? 4096) || caller >= (this.options.maxPerCaller ?? 1024)) this.fail("request_quota_exceeded");
      const receipt: Receipt = {
        version: 1, id: clientRequest.id, payloadHash: clientRequest.payloadHash,
        ...(nativePayloadHash && { nativePayloadHash }),
        ...(guard?.requireAttachments && { requiresBlobGrant: true as const }),
        ownerInstanceId: this.options.ownerInstanceId, backend: request.backend, threadId: request.threadId,
        queueEntryId: this.options.queueEntryId?.(scope, clientRequest.id) ?? `durable-${operation === "steerTurn" ? "steer" : "turn"}:${createHash("sha256").update(JSON.stringify([scope, clientRequest.id])).digest("hex")}`,
        state: "accepted", acceptedAt: admitNow, updatedAt: admitNow, expiresAt,
        ...(operation === "steerTurn" ? { operation: "steerTurn" as const } : {}),
      };
      this.options.storage.insert(scope, receipt);
      return receipt;
    });
    const claimed = this.transaction(() => {
      const current = this.read(scope, admitted.id);
      if (!current || current.state !== "accepted" || current.result) return false;
      this.write(scope, { ...current, state: "dispatching", updatedAt: this.now() });
      return true;
    });
    if (!claimed) {
      const latest = this.read(scope, admitted.id);
      return latest ? this.reconcile(scope, latest) : { ...admitted, state: "uncertain", updatedAt: this.now() };
    }
    try {
      const response = operation === "steerTurn"
        ? await this.options.steer!({ ...(request as DurableSteerPayload), requestId: admitted.queueEntryId }, this.originalScope(scope))
        : await this.options.dispatch({ ...(request as DurableTurnPayload),
          delivery: (request as DurableTurnPayload).delivery ?? "new_turn", queueEntryId: admitted.queueEntryId }, scope);
      // Control error text may contain provider/private details. Keep only its code.
      const sanitized = "ok" in response && !response.ok
        ? { ...response, error: { code: response.error.code, message: `Steering could not be proved: ${response.error.code}.` } }
        : response;
      const settled = this.transaction(() => {
        const current = this.read(scope, admitted.id);
        if (!current) {
          const fallbackState = operation === "steerTurn"
            ? ("ok" in sanitized && sanitized.ok ? "dispatched" : "uncertain")
            : "queueStatus" in sanitized && sanitized.queueStatus === "queued" ? "accepted" : "dispatched";
          return { ...admitted, result: sanitized, state: fallbackState, updatedAt: this.now() } as Receipt;
        }
        // Queue lifecycle can reach terminal before the submission promise settles.
        const result = operation === "startTurn" && "queueStatus" in sanitized && sanitized.queueStatus === "queued"
          && (current.state === "dispatched" || current.state === "completed") && current.result
          ? current.result : sanitized;
        const state = operation === "steerTurn"
          ? (current.state === "uncertain" ? "uncertain" : "ok" in result && result.ok ? "dispatched" : "uncertain")
          : current.state === "uncertain" ? "uncertain" : current.state === "completed" ? "completed" : current.state === "dispatched" ? "dispatched"
            : "queueStatus" in result && result.queueStatus === "queued" ? "accepted" : "dispatched";
        // A late queue ACK cannot advance a projection already confirmed
        // by an earlier start/terminal event in this same dispatch.
        if (current.requiresBlobGrant && current.state === state && isDeepStrictEqual(current.result, result)) return current;
        const receipt = {
          ...current, result,
          state,
          updatedAt: this.now(),
        } as Receipt;
        this.write(scope, receipt);
        return receipt;
      });
      // Only the claimant attributes the input. An early start may already
      // have replaced the queue entry in the committed projection.
      if (!("operation" in settled) && settled.result) this.options.onTurnAccepted?.(scope, settled.result);
      // Shutdown may have retired a committed queued acceptance before the
      // dispatch promise settled. Do not acknowledge a FIFO that no longer exists.
      return await this.reconcile(scope, settled);
    } catch (error) {
      const refusedBeforeStart = boundedStart !== undefined
        && error instanceof DurableTurnRequestError && error.code === "request_start_refused";
      // Do not persist provider errors (may contain prompts, paths or secrets).
      return this.transaction(() => {
        const current = this.read(scope, admitted.id);
        if (!current) {
          return (refusedBeforeStart
            ? { ...admitted, state: "completed", outcome: "failed", updatedAt: this.now() }
            : { ...admitted, state: "uncertain", updatedAt: this.now() }) as Receipt;
        }
        if (current.state !== "completed" && current.state !== "dispatched") {
          this.write(scope, refusedBeforeStart
            ? { ...current, state: "completed", outcome: "failed", updatedAt: this.now() }
            : { ...current, state: "uncertain", updatedAt: this.now() });
        }
        return this.read(scope, admitted.id)!;
      });
    }
  }

  async get(scope: string, request: GetDurableTurnRequest, check?: Guard["check"]): Promise<DurableTurnReceipt | null> {
    return this.getReceipt(scope, request, scope, check) as Promise<DurableTurnReceipt | null>;
  }

  async getSteer(scope: string, request: GetDurableTurnRequest): Promise<DurableSteerReceipt | null> {
    return this.getReceipt(this.steerScope(scope), request, scope) as Promise<DurableSteerReceipt | null>;
  }

  private async getReceipt(scope: string, request: GetDurableTurnRequest, authorizeScope = scope, check?: Guard["check"]): Promise<Receipt | null> {
    this.validateScope(scope);
    if (!request || !UUID.test(request.id) || typeof request.backend !== "string" || !request.backend
      || typeof request.threadId !== "string" || !request.threadId || request.threadId.length > 512) this.fail("request_invalid");
    await this.options.authorize(authorizeScope, request);
    const receipt = this.read(scope, request.id);
    check?.(receipt?.requiresBlobGrant);
    if (!receipt || receipt.expiresAt <= this.now()) return null;
    if (receipt.backend !== request.backend || receipt.threadId !== request.threadId) this.fail("request_conflict");
    return this.reconcile(scope, receipt);
  }

  /** Proven owner queue lifecycle boundaries only; no writes per streamed item. */
  observeQueueEvent(event: {
    backend: DurableTurnReceipt["backend"];
    threadId: string;
    queueEntryId: string;
    status: string;
    turnId?: string;
    terminalStatus?: string;
  }): void {
    if (!["started", "terminal", "failed", "blocked", "cancelled"].includes(event.status)) return;
    // Queue availability (idle/notLoaded/unknown) is not a turn outcome.
    const outcome = event.status === "cancelled" || event.terminalStatus === "turn/cancelled" ? "cancelled"
      : event.terminalStatus === "turn/failed" ? "failed"
        : event.terminalStatus === "turn/completed" ? "completed" : undefined;
    if (event.status === "terminal" && !outcome) return;
    const existing = this.options.storage.readQueueReceipt(event.queueEntryId);
    if (!existing) return;
    if (existing.state === "completed" || (event.status === "started" && existing.state === "dispatched")) return;
    this.transaction(() => {
      const row = this.options.storage.findQueueReceipt(event.queueEntryId);
      if (!row) return;
      const receipt = row.receipt;
      if (receipt.backend !== event.backend || receipt.threadId !== event.threadId || receipt.state === "completed") return;
      if (event.status === "started") {
        if (!event.turnId || receipt.state === "dispatched") return;
        this.write(row.scope, { ...receipt, state: "dispatched", updatedAt: this.now(), result: {
          backend: event.backend, threadId: event.threadId, queueEntryId: event.queueEntryId, turnId: event.turnId, queueStatus: "started",
        } });
      } else if (event.status === "failed" || event.status === "blocked") {
        // A submission failure is not proof that the provider rejected it. A
        // blocked entry failed too, but stays queued until someone retries it.
        if (receipt.state !== "dispatched" && receipt.state !== "uncertain") {
          this.write(row.scope, { ...receipt, state: "uncertain", updatedAt: this.now() });
        }
      } else {
        this.write(row.scope, { ...receipt, state: "completed", outcome, updatedAt: this.now() });
      }
    });
  }

  private async reconcile(scope: string, receipt: Receipt): Promise<Receipt> {
    if (receipt.state === "accepted" && receipt.result && "queueStatus" in receipt.result && receipt.result.queueStatus === "queued" && this.options.isQueued) {
      const queued = await this.options.isQueued(receipt as DurableTurnReceipt).catch(() => false);
      if (!queued) return this.transaction(() => {
        const current = this.read(scope, receipt.id);
        if (!current) return { ...receipt, state: "uncertain", updatedAt: this.now() };
        if (current.state !== "accepted") return current;
        const uncertain: Receipt = { ...current, state: "uncertain", updatedAt: this.now() };
        this.write(scope, uncertain);
        return uncertain;
      });
      const latest = this.read(scope, receipt.id);
      if (!latest) return { ...receipt, state: "uncertain", updatedAt: this.now() };
      return this.reconcileStale(scope, latest);
    }
    return this.reconcileStale(scope, receipt);
  }

  private reconcileStale(scope: string, receipt: Receipt): Receipt {
    if (receipt.state !== "dispatching" || receipt.updatedAt > this.now() - STALE_DISPATCH_MS) return receipt;
    return this.transaction(() => {
      const current = this.read(scope, receipt.id);
      if (!current) return { ...receipt, state: "uncertain", updatedAt: this.now() };
      if (current.state !== "dispatching" || current.updatedAt > this.now() - STALE_DISPATCH_MS) return current;
      const uncertain: Receipt = { ...current, state: "uncertain", updatedAt: this.now() };
      this.write(scope, uncertain);
      return uncertain;
    });
  }

  private readonly listeners = new Set<(scope: string, id: string) => void>();
  private change?: { scope: string; id: string };

  onReceiptChanged(listener: (scope: string, id: string) => void) {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  // Only for a live projection after an authorized get. Never reconciles,
  // advances the cursor or publishes as a side effect of reading.
  projection(scope: string, id: string) {
    const row = this.read(scope, id);
    return row && row.expiresAt > this.now() && !("operation" in row) ? row : undefined;
  }

  private transaction<T>(work: () => T): T {
    // Each inbox transaction changes at most one receipt. Publish only
    // committed transitions and drain before another queue event can run.
    let result: T;
    try { result = this.options.storage.transaction(work); }
    catch (error) {
      this.change = undefined;
      throw error;
    }
    const changed = this.change;
    this.change = undefined;
    if (changed) {
      for (const listener of this.listeners) {
        try { listener(changed.scope, changed.id); }
        catch { /* A retired subscriber cannot fail a committed operation. */ }
      }
    }
    return result;
  }

  private read(scope: string, id: string): Receipt | undefined {
    return this.options.storage.read(scope, id);
  }

  private write(scope: string, receipt: Receipt): void {
    if (receipt.requiresBlobGrant) {
      receipt.receiptRevision = (receipt.receiptRevision ?? 0) + 1;
      this.change = { scope, id: receipt.id };
    }
    this.options.storage.write(scope, receipt);
  }

  private validateScope(scope: string): void {
    if (typeof scope !== "string" || !scope || scope.length > 512) this.fail("request_invalid");
  }
  private steerScope(scope: string): string {
    this.validateScope(scope);
    return JSON.stringify(["steerTurn", scope]);
  }
  private originalScope(scope: string): string {
    return (JSON.parse(scope) as string[])[1]!;
  }
  private now(): number { return (this.options.now ?? Date.now)(); }
  private fail(code: string): never { throw new DurableTurnRequestError(code); }
}
