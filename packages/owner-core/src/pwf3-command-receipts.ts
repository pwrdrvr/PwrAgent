import {
  DURABLE_TURN_REQUEST_RETENTION_MS, durableFederationCallerScope,
} from "@pwragent/shared/contracts/durable-turn-requests";
import { Pwf3CoreFeature, WireErrorCode as E, type DetCbor } from "@pwragent/shared/contracts/pwf3";
import {
  commands, commandSchemas, dispatchHashInput, getPwf3Operation, staleDispatchMs, type Dispatch, type Lookup, type Receipt, type ReplayCursor,
} from "@pwragent/shared/contracts/pwf3-registry";
import { encodeValue, projectValue, SchemaError, type Schema } from "@pwragent/shared/contracts/pwf3-schema";
import type { DurableRequestReceipt } from "./durable-turn-request-storage";

export interface CommandCaller {
  authenticatedOrigin: string;
  callerNamespace?: string;
  /** Verified local Connect host, never a value from a command or a route. */
  readonly pairedCommandHost?: string;
  grants: bigint;
  /** On the performance.now() clock, so a wall-clock change cannot expire live work. */
  readonly monotonicDeadline?: number;
  readonly signal?: AbortSignal;
}

/** The same deadline as a wall-clock time, for services that take an absolute `deadlineAt`. Convert at the call. */
export function wallDeadline({ monotonicDeadline }: Pick<CommandCaller, "monotonicDeadline">) {
  return monotonicDeadline === undefined ? undefined : Math.floor(Date.now() + monotonicDeadline - performance.now());
}

export interface CommandWork {
  key: string;
  workId: string;
  queueEntryId?: string;
}

export type CommandProgress<R = Receipt["result"]> = { result?: R } & (
  | { state: "accepted" } // Confirmed enqueue, still awaiting provider start.
  | { state: "dispatched" | "uncertain" }
  | { state: "completed"; outcome: NonNullable<Receipt["outcome"]> }
);

export type ConnectRefusal = typeof E.ERR_CONFLICT | typeof E.ERR_RESOURCE_NOT_FOUND | typeof E.ERR_INVALID_REQUEST;

export interface StoredCommand {
  /** Local-only terminal outcome. Never persist the operator-facing error text. */
  connectRefusal?: ConnectRefusal;
  receipt: Receipt;
  workId: string;
  requiredGrants: bigint;
  // A queued turn.start may have no turnId yet. Its acknowledgment must
  // survive restart independently of the optional wire result.
  queued: boolean;
}

// Serialize across owner processes, including the pre-cutover inbox. Commit
// work ID, receipt and command-topic append together before returning. Never
// persist the command body. snapshot() reads the current log (even after an
// epoch change), advance() reserves the cursor for the write in this transaction.
export interface CommandReceiptStore {
  transaction<T>(run: () => T): T;
  read(key: string): StoredCommand | undefined;
  readLegacy(scope: string, requestId: string): DurableRequestReceipt | undefined;
  writeLegacy(scope: string, receipt: DurableRequestReceipt, event: Receipt): void;
  snapshot(key: string, legacy?: DurableRequestReceipt): ReplayCursor;
  // Only a fresh admission supplies its time, fencing expired log incarnations.
  advance(key: string, admissionAt?: bigint): ReplayCursor;
  write(key: string, record: StoredCommand): void;
  // Return the earliest remaining expiry, or undefined for an empty inbox.
  pruneExpired(nowMs: bigint): bigint | undefined;
}

type Encode = (value: DetCbor) => Uint8Array;

export async function commandHash(request: Dispatch, encode: Encode) {
  const bytes = encode(dispatchHashInput(request));
  return new Uint8Array(await crypto.subtle.digest("SHA-256", new Uint8Array(bytes)));
}

function equal(a: Uint8Array, b: Uint8Array) {
  return a.length === b.length && a.every((byte, i) => byte === b[i]);
}

export class CommandError extends Error {
  constructor(readonly code: E, message = `PWF3 request failed (${code})`) {
    super(message);
  }
}

export function legacyReceipt(row: DurableRequestReceipt, snapshot: ReplayCursor): Receipt {
  if (!/^[0-9a-f]{64}$/.test(row.payloadHash)) throw new CommandError(E.ERR_STORAGE_IO);
  const turnId = row.result && "turnId" in row.result && row.result.turnId;
  return {
    tag: "operation" in row ? "turn.steer" : "turn.start",
    owner: row.ownerInstanceId, requestId: row.id,
    target: { threadId: row.threadId, backend: row.backend },
    payloadHash: Uint8Array.from(row.payloadHash.match(/../g)!, pair => parseInt(pair, 16)),
    state: row.state, acceptedAtMs: BigInt(row.acceptedAt), updatedAtMs: BigInt(row.updatedAt),
    expiresAtMs: BigInt(row.expiresAt), queueEntryId: row.queueEntryId, snapshot,
    ...(turnId ? { result: { turnId } } : {}),
    ...(row.outcome ? { outcome: row.outcome } : {}),
  };
}

// Output delivered to the live caller is intentionally absent on replay.
export function hasTransientResult(tag: Receipt["tag"]) {
  return tag === "pty.reattach" || tag === "git.draft";
}

type Command = Dispatch | Lookup;

/** A direct phone addresses its pairing host. Keep that owner in the hashed
 * payload and receipt, but keep the native journal keyed by the desktop. */
export function commandWireOwner(owner: string, caller: CommandCaller, request: Command) {
  if (caller.callerNamespace !== undefined || !caller.pairedCommandHost) return owner;
  return request.tag === "git.merge"
    || (request.tag === "operator.respond" && request.target.operatorAction === "decide")
    || request.tag === "pty.open" || request.tag === "pty.detach" || request.tag === "pty.reattach" || request.tag === "pty.close"
    ? caller.pairedCommandHost : owner;
}

export function matchCommand(encode: Encode, request: Command, prior: Receipt, hash?: Uint8Array) {
  const target = commandSchemas(request.tag).lookup;
  const bytes = (value: Command | Receipt) => encode(encodeValue(target, {
    tag: request.tag, owner: value.owner, requestId: value.requestId, target: value.target,
  }));
  if (prior.tag !== request.tag || !equal(bytes(request), bytes(prior))
    || (hash && !equal(hash, prior.payloadHash))
    || ("payloadHash" in request && !equal(request.payloadHash, prior.payloadHash))) {
    throw new CommandError(E.ERR_CONFLICT);
  }
}

export { endedUncertain } from "@pwragent/shared/contracts/pwf3-registry";

type Run = (work: CommandWork, request: Dispatch) => Promise<CommandProgress>;

/** Local fields a finished command's result carried that the wire has no key for. */
export type ReplyDrift = { dropped: readonly string[]; lost?: string };

export class CommandReceipts {
  private readonly pending = new Map<string, Promise<Receipt>>();
  private nextPruneAt = 0n;

  constructor(private readonly owner: string, private readonly store: CommandReceiptStore,
    private readonly encode: Encode, private readonly now: () => number = Date.now,
    private readonly onReplyDrift?: (tag: Receipt["tag"], drift: ReplyDrift) => void) {}

  // The effect already ran, so nothing about its result can fail the command.
  // A refusal here would tell the caller that finished work never happened, and
  // a retry would repeat it. Leave out what the wire cannot carry, and keep the
  // state and outcome even when no result survives.
  private settle(tag: Receipt["tag"], progress: CommandProgress): CommandProgress {
    if (progress.result === undefined) return progress;
    try {
      const { value, dropped } = projectValue(commands[tag].result as Schema<Receipt["result"]>, progress.result);
      if (dropped.length) this.report(tag, { dropped });
      return { ...progress, result: value };
    } catch (error) {
      const path = error instanceof SchemaError ? error.path.filter(part => typeof part === "string").join(".") : "";
      this.report(tag, { dropped: [], lost: path || "result" });
      const { result: _result, ...rest } = progress;
      return rest as CommandProgress;
    }
  }

  private report(tag: Receipt["tag"], drift: ReplyDrift) {
    try {
      this.onReplyDrift?.(tag, drift);
    } catch {
      // Diagnostics only. The receipt still has to be saved.
    }
  }

  private identity(caller: CommandCaller, request: Command) {
    const { authenticatedOrigin, callerNamespace } = caller;
    const wireOwner = commandWireOwner(this.owner, caller, request);
    if (!authenticatedOrigin || request.owner !== wireOwner || request.callerScope !== callerNamespace
      || ("owner" in request.target && request.target.owner !== wireOwner)) {
      throw new CommandError(E.ERR_SCOPE_DENIED);
    }
    const scope = durableFederationCallerScope(authenticatedOrigin, callerNamespace);
    return { scope, key: JSON.stringify([this.owner, scope, request.requestId]) };
  }

  private existing(key: string, scope: string, request: Command, now: bigint, grants: bigint, hash?: Uint8Array) {
    const saved = this.store.read(key);
    if (saved && saved.receipt.expiresAtMs > now) {
      // A Lookup has no typedInput. Recover additional grants (for example
      // attachments) from admission without persisting sensitive inputs.
      if (saved.requiredGrants & ~grants) throw new CommandError(E.ERR_SCOPE_DENIED);
      matchCommand(this.encode, request, saved.receipt, hash);
      const prior = saved.receipt;
      if (prior.state === "dispatching" && now - prior.updatedAtMs >= staleDispatchMs
        && !(prior.tag === "todo.action" && this.pending.has(saved.workId))) {
        const receipt = this.save({ key, workId: saved.workId }, saved.requiredGrants, {
          ...prior, state: "uncertain", updatedAtMs: now, snapshot: this.store.advance(key),
        });
        return { receipt, saved };
      }
      return { receipt: { ...prior, snapshot: this.store.snapshot(key) }, saved };
    }
    // Start and steer had separate ID spaces. Preserve both lookups even
    // when both rows exist, and fence every other command from either ID.
    const steer = JSON.stringify(["steerTurn", scope]);
    for (const old of request.tag === "turn.steer" ? [steer, scope] : [scope, steer]) {
      const row = this.store.readLegacy(old, request.requestId);
      if (!row || BigInt(row.expiresAt) <= now) continue;
      // Marked rows require the authenticated durable attachment lookup.
      if (row.requiresBlobGrant) throw new CommandError(E.ERR_SCOPE_DENIED);
      // V1 hashed a different submission format. A copied digest cannot
      // prove the submitted native body. Only a Lookup may read this row.
      if (hash) throw new CommandError(E.ERR_CONFLICT);
      const receipt = legacyReceipt(row, this.store.snapshot(key, row));
      matchCommand(this.encode, request, receipt);
      if (row.state === "dispatching" && now - BigInt(row.updatedAt) >= staleDispatchMs) {
        const stale = { ...row, state: "uncertain" as const, updatedAt: Number(now) };
        const event = legacyReceipt(stale, this.store.advance(key));
        this.store.writeLegacy(old, stale, event);
        return { receipt: event };
      }
      return { receipt };
    }
  }

  lookup(caller: CommandCaller, request: Lookup): Receipt {
    const { key, scope } = this.identity(caller, request);
    return this.store.transaction(() => {
      const prior = this.existing(key, scope, request, BigInt(this.now()), caller.grants);
      if (!prior) throw new CommandError(E.ERR_RESOURCE_NOT_FOUND);
      const { receipt, saved } = prior;
      // Earlier builds exposed the reserved work ID while the operation
      // was still unclaimed. It is not evidence of queue insertion.
      if (receipt.tag === "turn.start" && receipt.state === "accepted" && saved && !saved.queued && !receipt.result) {
        const { queueEntryId: _reservation, ...unclaimed } = receipt;
        return unclaimed;
      }
      return receipt;
    });
  }

  async dispatch(caller: CommandCaller, input: Dispatch, run: Run): Promise<Receipt> {
    const request = structuredClone(input);
    const { key, scope } = this.identity(caller, request);
    const wire = encodeValue(commandSchemas(request.tag).dispatch, request);
    // Ingress has already checked negotiation. Retain all native grants,
    // including the blob grant on a join, for subsequent receipt lookups.
    const { requiredGrantScopes } = getPwf3Operation("command.dispatch", request.tag)!.resolve(wire, undefined,
      Pwf3CoreFeature.CORE_NATIVE | Pwf3CoreFeature.CORE_JOIN_RUNNING);
    if (requiredGrantScopes & ~caller.grants) throw new CommandError(E.ERR_SCOPE_DENIED);
    const hash = await commandHash(request, this.encode);
    const admission = this.store.transaction(() => {
      const now = BigInt(this.now());
      const existing = this.existing(key, scope, request, now, caller.grants, hash);
      if (existing) {
        const { receipt: prior, saved } = existing;
        // An ID can outlive its retention window while a provider is blocked.
        // Join only the durable work incarnation that is still dispatching.
        if (saved && prior.state === "dispatching") return { prior: this.pending.get(saved.workId) ?? prior };
        if (!saved || prior.state !== "accepted" || saved.queued || prior.result) return { prior };
        return { work: { key, workId: saved.workId, queueEntryId: prior.tag === "turn.start" ? saved.workId : prior.queueEntryId } };
      }
      if (!equal(hash, request.payloadHash)) throw new CommandError(E.ERR_INVALID_REQUEST);
      const created = request.createdAtMs < now ? request.createdAtMs : now;
      const expiresAtMs = created + BigInt(DURABLE_TURN_REQUEST_RETENTION_MS);
      if (expiresAtMs <= now) throw new CommandError(E.ERR_RESOURCE_NOT_FOUND);
      // Lookup always enforces expiry, including entries from other owners.
      // Sweep once per burst, revisiting the shared inbox within a minute
      // even if another process has admitted an earlier expiry.
      let nextPruneAt = this.nextPruneAt;
      if (now >= nextPruneAt) {
        const earliest = this.store.pruneExpired(now);
        nextPruneAt = now + 60_000n;
        if (earliest !== undefined && earliest < nextPruneAt) nextPruneAt = earliest;
      }
      const workId = crypto.randomUUID();
      const queued = request.tag === "turn.queue" || request.tag === "turn.start" || request.tag === "turn.steer";
      const work: CommandWork = { key, workId, ...(queued ? { queueEntryId: workId } : {}) };
      const { tag, target, owner, requestId } = request;
      // Hashing yields to the caller. Check its lifetime at the last point
      // before a fresh admission. Previously accepted work belongs to the owner.
      if (caller.signal?.aborted) throw new CommandError(E.ERR_CANCELLED);
      if (caller.monotonicDeadline !== undefined && caller.monotonicDeadline <= performance.now()) {
        throw new CommandError(E.ERR_DEADLINE_EXCEEDED);
      }
      this.save(work, requiredGrantScopes, {
        tag, target, owner, requestId, payloadHash: hash, state: "accepted",
        acceptedAtMs: now, updatedAtMs: now, expiresAtMs,
        ...(queued && tag !== "turn.start" ? { queueEntryId: workId } : {}),
        snapshot: this.store.advance(key, now),
      } as Receipt);
      return { work, nextPruneAt: expiresAtMs < nextPruneAt ? expiresAtMs : nextPruneAt };
    });
    if (admission.prior) return admission.prior;
    if (admission.nextPruneAt !== undefined) this.nextPruneAt = admission.nextPruneAt;
    const result = Promise.resolve().then(() => this.execute(admission.work, request, run));
    this.pending.set(admission.work.workId, result);
    try {
      return await result;
    } finally {
      this.pending.delete(admission.work.workId);
    }
  }

  private save(work: CommandWork, requiredGrants: bigint, receipt: Receipt, queued = false) {
    encodeValue(commandSchemas(receipt.tag).receipt, receipt);
    this.store.write(work.key, { receipt, workId: work.workId, requiredGrants, queued });
    return receipt;
  }

  private async execute(work: CommandWork, request: Dispatch, run: Run) {
    // Another owner can resume the admission between the two commits.
    // Only the transaction that changed unclaimed -> dispatching may run.
    const existing = this.store.transaction(() => {
      const now = BigInt(this.now());
      const saved = this.current(work, now);
      const prior = saved.receipt;
      if (prior.state !== "accepted" || saved.queued || prior.result) {
        return { ...prior, snapshot: this.store.snapshot(work.key) };
      }
      this.save(work, saved.requiredGrants, {
        ...prior, state: "dispatching", updatedAtMs: now > prior.updatedAtMs ? now : prior.updatedAtMs,
        ...(prior.tag === "turn.start" && { queueEntryId: work.workId }),
        snapshot: this.store.advance(work.key),
      });
    });
    if (existing) return existing;
    let progress: CommandProgress;
    try {
      progress = await run({ ...work }, structuredClone(request));
    } catch {
      progress = { state: "uncertain" };
    }
    return this.update(work, progress);
  }

  private current(work: CommandWork, now: bigint) {
    const saved = this.store.read(work.key);
    if (!saved || saved.workId !== work.workId || saved.receipt.expiresAtMs <= now) {
      throw new CommandError(E.ERR_RESOURCE_NOT_FOUND);
    }
    return saved;
  }

  // Queue workers may finish before the dispatch callback returns. A late
  // acknowledgment must never replace a terminal result or a newer work ID.
  update(work: CommandWork, reported: CommandProgress) {
    return this.store.transaction(() => {
      const now = BigInt(this.now());
      const saved = this.current(work, now);
      const prior = saved.receipt;
      const progress = this.settle(prior.tag, reported);
      const queued = progress.state === "accepted";
      if (queued && !prior.queueEntryId) throw new CommandError(E.ERR_INVALID_REQUEST);
      if (prior.state === "completed" || prior.state === progress.state
        || (queued && prior.state !== "dispatching")
        || (prior.state === "dispatched" && progress.state !== "completed")) {
        // A terminal event can beat the provider ACK. Fill the missing
        // identity once without undoing the terminal state or outcome.
        if (!hasTransientResult(prior.tag) && (prior.state === "completed" || prior.state === "dispatched")
          && prior.result === undefined && progress.state === "dispatched" && progress.result !== undefined) {
          return this.save(work, saved.requiredGrants, {
            ...prior, result: progress.result, updatedAtMs: now > prior.updatedAtMs ? now : prior.updatedAtMs,
            snapshot: this.store.advance(work.key),
          } as Receipt);
        }
        return { ...prior, snapshot: this.store.snapshot(work.key) };
      }
      return this.save(work, saved.requiredGrants, {
        ...prior, state: progress.state,
        ...("result" in progress && progress.result !== undefined ? { result: progress.result } : {}),
        ...(progress.state === "completed" ? { outcome: progress.outcome } : {}),
        updatedAtMs: now > prior.updatedAtMs ? now : prior.updatedAtMs,
        snapshot: this.store.advance(work.key),
      } as Receipt, queued);
    });
  }
}
