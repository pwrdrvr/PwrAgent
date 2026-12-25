import type { AgentEvent } from "@pwragent/shared/contracts/agent";
import { DURABLE_TURN_REQUEST_RETENTION_MS } from "@pwragent/shared/contracts/durable-turn-requests";
import { isAppServerBackendKind } from "@pwragent/shared/contracts/navigation";
import { WireErrorCode as E } from "@pwragent/shared/contracts/pwf3";
import type { Lookup, Receipt } from "@pwragent/shared/contracts/pwf3-registry";

export type ContactQueueOutcome = {
  status: "started" | "cancelled" | "failed";
  turnId?: string;
  errorMessage?: string;
};

type TurnStartReceipt = Extract<Receipt, { tag: "turn.start" }>;
type TurnStartLookup = Extract<Lookup, { tag: "turn.start" }>;

export interface ContactQueueSubscription {
  readonly current?: { readonly state: Receipt };
  suspend(): void;
  resume(): Promise<void>;
}

export interface ContactQueueWatchClient {
  readonly threadsVersion: number;
  readonly sessionSignal?: AbortSignal;
  subscribeCommand(
    scope: Lookup,
    changed: (receipt: Receipt) => void,
    failed: (error: unknown) => void,
  ): ContactQueueSubscription;
}

const MAX_WATCHED_CONTACT_QUEUES = 128;

export function contactQueueOutcomeFromReceipt(receipt: TurnStartReceipt): ContactQueueOutcome | undefined {
  if (receipt.state === "accepted" || receipt.state === "dispatching") return;
  const turnId = receipt.result && "turnId" in receipt.result ? receipt.result.turnId : undefined;
  if (turnId) return { status: "started", turnId };
  if (receipt.state === "dispatched") return;
  if (receipt.state === "uncertain") return { status: "failed" };
  const errorMessage = receipt.result && "refusalReason" in receipt.result
    ? receipt.result.refusalReason : undefined;
  return receipt.outcome === "cancelled"
    ? { status: "cancelled", ...(errorMessage ? { errorMessage } : {}) }
    : { status: "failed", ...(errorMessage ? { errorMessage } : {}) };
}

function isPermanentQueueWatchError(error: unknown): boolean {
  const code = typeof error === "number" ? error
    : error && typeof error === "object" && "code" in error ? error.code : undefined;
  return code === E.ERR_SCOPE_DENIED || code === E.ERR_PEER_REVOKED
    || code === E.ERR_PROFILE_UNSUPPORTED || code === E.ERR_INVALID_REQUEST
    || code === E.ERR_RESOURCE_NOT_FOUND || code === E.ERR_CONFLICT;
}

export function createContactQueueTracker(options: {
  client(peer: string): ContactQueueWatchClient | undefined;
  nextHop(peer: string): string | undefined;
  emit(event: AgentEvent): void;
  now?: () => number;
}) {
  const now = options.now ?? Date.now;
  type Entry = {
    peer: string;
    lookup: TurnStartLookup;
    queueEntryId: string;
    expiresAtMs: number;
    watch?: ContactQueueSubscription;
  };
  const entries = new Map<string, Entry>();

  function drop(id: string) {
    const entry = entries.get(id);
    if (!entry) return;
    entries.delete(id);
    entry.watch?.suspend();
  }

  function deliver(id: string, receipt: Receipt | undefined) {
    const entry = entries.get(id);
    if (!entry || !receipt || receipt.tag !== "turn.start") return;
    const outcome = contactQueueOutcomeFromReceipt(receipt);
    if (!outcome) return;
    drop(id);
    const { backend, threadId } = entry.lookup.target;
    if (!isAppServerBackendKind(backend)) return;
    options.emit({
      backend,
      federationTarget: { scope: "remote", instanceId: entry.peer },
      notification: {
        method: "thread/turnQueue/updated",
        params: {
          threadId,
          queueEntryId: entry.queueEntryId,
          origin: "messaging",
          status: outcome.status,
          ...(outcome.turnId ? { turnId: outcome.turnId } : {}),
          ...(outcome.errorMessage ? { errorMessage: outcome.errorMessage } : {}),
        },
      },
    });
  }

  function start(id: string, entry: Entry, client: ContactQueueWatchClient) {
    if (entries.get(id) !== entry) return;
    if (now() >= entry.expiresAtMs || client.threadsVersion < 9) {
      drop(id);
      return;
    }
    entry.watch?.suspend();
    const watch = client.subscribeCommand(
      entry.lookup,
      receipt => deliver(id, receipt),
      error => {
        if (entries.get(id) !== entry || entry.watch !== watch) return;
        entry.watch = undefined;
        if (isPermanentQueueWatchError(error) || now() >= entry.expiresAtMs) {
          entries.delete(id);
        }
      },
    );
    entry.watch = watch;
    void watch.resume().then(() => {
      if (entries.get(id) === entry && entry.watch === watch) {
        deliver(id, watch.current?.state);
      }
    }).catch(() => undefined);
  }

  return {
    watch(peer: string, receipt: TurnStartReceipt, client: ContactQueueWatchClient) {
      if (!receipt.queueEntryId || !receipt.target.refusalReason || receipt.owner !== peer) return;
      const id = JSON.stringify([peer, receipt.requestId]);
      drop(id);
      if (entries.size >= MAX_WATCHED_CONTACT_QUEUES) {
        drop(entries.keys().next().value!);
      }
      const ttlMs = Math.min(
        DURABLE_TURN_REQUEST_RETENTION_MS,
        Math.max(0, Number(receipt.expiresAtMs - receipt.acceptedAtMs)),
      );
      const entry: Entry = {
        peer,
        lookup: {
          tag: "turn.start",
          owner: peer,
          requestId: receipt.requestId,
          target: structuredClone(receipt.target),
        },
        queueEntryId: receipt.queueEntryId,
        expiresAtMs: now() + ttlMs,
      };
      entries.set(id, entry);
      start(id, entry, client);
    },
    resume(peer?: string) {
      const currentTime = now();
      for (const [id, entry] of [...entries]) {
        if (peer !== undefined && entry.peer !== peer && options.nextHop(entry.peer) !== peer) continue;
        if (currentTime >= entry.expiresAtMs) {
          drop(id);
          continue;
        }
        if (entry.watch) continue;
        const client = options.client(entry.peer);
        if (!client || client.sessionSignal?.aborted) continue;
        start(id, entry, client);
      }
    },
    dispose() {
      for (const id of [...entries.keys()]) drop(id);
    },
  };
}
