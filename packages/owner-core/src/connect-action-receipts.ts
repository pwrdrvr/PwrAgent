import { WireErrorCode as E, type DetCbor } from "@pwragent/shared/contracts/pwf3";
import { commands, type Lookup, type Receipt } from "@pwragent/shared/contracts/pwf3-registry";
import { decodeValue, type Schema } from "@pwragent/shared/contracts/pwf3-schema";
import { CommandError, matchCommand, type CommandReceiptStore, type CommandWork, type ConnectRefusal } from "./pwf3-command-receipts";

export const connectLifetimeMs = 3_600_000;
const skewMs = 5 * 60_000;
const maxAdmissionsPerHour = 4096;

export interface ConnectAdmissionWindow {
  hour: number;
  count: number;
  prunedThrough: number;
}

export interface ConnectReceiptStore extends Pick<CommandReceiptStore, "transaction" | "read" | "advance" | "write" | "pruneExpired"> {
  connectWindow(): ConnectAdmissionWindow;
  saveConnectWindow(window: ConnectAdmissionWindow): void;
}

export const connectActionTags = ["thread.create", "todo.action", "todo.resolve", "todo.check", "todo.deploy"] as const;
export type ConnectActionRequest = Extract<Lookup, { tag: typeof connectActionTags[number] }>;

export function actionIdentity(principal: string, request: ConnectActionRequest) {
  const { owner, tag, requestId } = request;
  if (!principal || request.callerScope !== undefined || ("owner" in request.target && request.target.owner !== owner)) {
    throw new CommandError(E.ERR_SCOPE_DENIED);
  }
  // A distinct tuple from native commands and the legacy turn inbox. A
  // delegated principal includes the authenticating gateway, never a socket.
  return JSON.stringify(["connect", owner, principal, tag, requestId]);
}

/** A synchronous claim immediately before the effect. No command body to resume after a crash. */
export class ConnectActionReceipts {
  constructor(private readonly store: ConnectReceiptStore, private readonly encode: (value: DetCbor) => Uint8Array) {}

  lookup(key: string, request: ConnectActionRequest, hash?: Uint8Array) {
    const saved = this.store.read(key);
    if (!saved || saved.receipt.expiresAtMs <= BigInt(Date.now())) return;
    const prior = saved.receipt;
    matchCommand(this.encode, request, prior, hash);
    if (saved.connectRefusal !== undefined && prior.state === "completed" && prior.outcome === "failed") {
      throw new CommandError(saved.connectRefusal);
    }
    return prior;
  }

  claim(key: string, request: ConnectActionRequest, hash: Uint8Array, created: number, received: number) {
    return this.store.transaction(() => {
      const prior = this.lookup(key, request, hash);
      if (prior) return { prior };
      const now = Date.now();
      const window = this.store.connectWindow();
      const hour = Math.max(window.hour, Math.floor(now / connectLifetimeMs));
      // Even a rollback following a sweep by another owner cannot revive a
      // pruned request. Account for permitted phone clock skew in retention.
      if (created + connectLifetimeMs <= Math.max(now, window.prunedThrough)) throw new CommandError(E.ERR_RESOURCE_NOT_FOUND);
      if (Math.max(created, received) > now + skewMs) throw new CommandError(E.ERR_INVALID_REQUEST);
      if (hour === window.hour && window.count >= maxAdmissionsPerHour) throw new CommandError(E.ERR_OVERLOADED_BUSY);
      this.store.saveConnectWindow({
        hour, count: hour === window.hour ? window.count + 1 : 1,
        prunedThrough: hour > window.hour ? Math.max(now, window.prunedThrough) : window.prunedThrough,
      });
      if (hour > window.hour) this.store.pruneExpired(BigInt(now));
      const work = { key, workId: crypto.randomUUID() };
      const receipt = {
        ...request, payloadHash: hash, state: "dispatching",
        acceptedAtMs: BigInt(now), updatedAtMs: BigInt(now),
        expiresAtMs: BigInt(Math.max(now, created, received) + connectLifetimeMs),
        snapshot: this.store.advance(key, BigInt(now)),
      } as Receipt;
      this.store.write(key, { receipt, workId: work.workId, requiredGrants: 15n, queued: false });
      return { work };
    });
  }

  complete(work: CommandWork, outcome: { result: DetCbor } | { refused: ConnectRefusal }) {
    return this.store.transaction(() => {
      const saved = this.store.read(work.key);
      const now = BigInt(Date.now());
      if (!saved || saved.workId !== work.workId || saved.receipt.expiresAtMs <= now
        || saved.receipt.state !== "dispatching") throw new CommandError(E.ERR_RESOURCE_NOT_FOUND);
      const prior = saved.receipt;
      const snapshot = this.store.advance(work.key);
      const updatedAtMs = now > prior.acceptedAtMs ? now : prior.acceptedAtMs;
      if ("refused" in outcome) {
        const receipt = { ...prior, state: "completed", outcome: "failed", updatedAtMs, snapshot } as Receipt;
        this.store.write(work.key, { ...saved, receipt, connectRefusal: outcome.refused });
        return receipt;
      }
      const result = decodeValue(commands[prior.tag].result as Schema, outcome.result);
      const receipt = { ...prior, result, state: "completed", outcome: "completed", updatedAtMs, snapshot } as Receipt;
      // Arbitrary action output and setup diagnostics are live-only.
      const durable = structuredClone(receipt);
      if (durable.tag === "todo.action" && durable.result) {
        delete durable.result.result;
        if (durable.result.startedThread?.setupFailure) durable.result.startedThread.setupFailure = "Setup failed.";
      }
      if (durable.tag === "thread.create" && durable.result?.codexEnvironmentStartupFailure) {
        durable.result.codexEnvironmentStartupFailure.message = "Setup failed.";
      }
      this.store.write(work.key, { ...saved, receipt: durable });
      return receipt;
    });
  }
}
