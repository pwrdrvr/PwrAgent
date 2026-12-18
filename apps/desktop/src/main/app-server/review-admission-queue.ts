import { buildThreadIdentityKey } from "@pwragent/shared/contracts/navigation";
import type { PendingReviewStartRecord } from "./backend-registry-types";

type ReviewAdmissionFields = Omit<PendingReviewStartRecord, "status" | "reviewThreadId" | "reviewTurnId" | "error">;
export type ReviewAdmission = ReviewAdmissionFields & (
  | { readonly status: "scheduled" | "starting" }
  | { readonly status: "started"; readonly reviewThreadId: string; readonly reviewTurnId: string }
  | { readonly status: "cancelled" | "failed"; readonly error: string }
);

type Owner = Pick<ReviewAdmission, "backend" | "threadId">;
type Binding = {
  turnId: string;
  deferred: boolean;
  revision: number;
  updatedAt: number;
  members: Set<Entry>;
};
type Entry = {
  receipt: ReviewAdmission;
  binding?: Binding;
  joinedRevision: number;
  onChange?: (receipt: ReviewAdmission) => void;
};
type Queue = {
  entries: Entry[];
  head: number;
  keys: Map<string, Entry>;
  bindings: Set<Binding>;
};

function requestKey(key: string, agent: boolean): string {
  return agent ? `agent:${key}` : `operator:${key}`;
}

// Only scheduled requests follow a turn. Claims and outcomes retain the
// binding they observed, even when the next start moves the rest of the FIFO.
function snapshot({ receipt, binding, joinedRevision }: Entry): ReviewAdmission {
  if (!binding || joinedRevision === binding.revision) return receipt;
  const { awaitingTurnBoundary: _previous, ...rest } = receipt;
  return {
    ...rest, invokingTurnId: binding.turnId, updatedAt: binding.updatedAt,
    ...(binding.deferred ? { awaitingTurnBoundary: true } : {}),
  };
}

function accepts(previous: ReviewAdmission | undefined, next: ReviewAdmission): boolean {
  if (!previous) return next.status === "scheduled";
  if (previous.status === "scheduled") return ["scheduled", "starting", "cancelled"].includes(next.status);
  // A competing turn can win while the claimed review awaits preparation.
  return previous.status === "starting" && ["scheduled", "started", "failed"].includes(next.status);
}

/** RegistryTurnState's receipt store. A waiting review never owns live activity. */
export class ReviewAdmissionQueue {
  private readonly threads = new Map<string, Queue>();
  private readonly receipts = new Map<string, Entry>();

  private queue(thread: Owner): Queue | undefined {
    return this.threads.get(buildThreadIdentityKey(thread.backend, thread.threadId));
  }

  list(thread?: Owner): ReviewAdmission[] {
    if (thread) return this.queue(thread)?.entries.map(snapshot) ?? [];
    return Array.from(this.threads.values()).flatMap(queue => queue.entries.map(snapshot));
  }

  get(id: string): ReviewAdmission | undefined {
    const entry = this.receipts.get(id);
    return entry && snapshot(entry);
  }

  // A workflow waits for its own admission, including a claim returned to
  // the FIFO after a competing turn wins. Other requests need no listener.
  observe(id: string, onChange: (receipt: ReviewAdmission) => void): () => void {
    const entry = this.receipts.get(id);
    if (!entry || entry.onChange) throw new Error("Expected a new review admission");
    entry.onChange = onChange;
    return () => { delete entry.onChange; };
  }

  findRequest(thread: Owner, key: string, agent: boolean): ReviewAdmission | undefined {
    const entry = this.queue(thread)?.keys.get(requestKey(key, agent));
    return entry && snapshot(entry);
  }

  // Walk only as far as the first successful claim. Bound the iteration at
  // admission time, but recheck cancellation and rebinding after each await.
  *scheduled(thread: Owner): Generator<ReviewAdmission> {
    const queue = this.queue(thread);
    if (!queue) return;
    const end = queue.entries.length;
    for (let index = queue.head; index < end; index++) {
      const entry = queue.entries[index]!;
      if (entry.binding) yield snapshot(entry);
    }
  }

  firstScheduled(thread: Owner, turnId: string, agent: boolean): ReviewAdmission | undefined {
    for (const review of this.scheduled(thread)) {
      if (review.invokingTurnId === turnId && (review.agentRequestKey !== undefined) === agent) return review;
    }
    return undefined;
  }

  hasWaiting(thread: Owner, turnId?: string): boolean {
    const queue = this.queue(thread);
    if (!queue) return false;
    for (const binding of queue.bindings) {
      if (binding.deferred || binding.turnId === turnId) return true;
    }
    return false;
  }

  rebind(thread: Owner, from: string | undefined, to: string | undefined, includeDeferred: boolean): void {
    const queue = this.queue(thread);
    if (!queue) return;
    const now = Date.now();
    let target: Binding | undefined;
    for (const binding of queue.bindings) {
      if (binding.turnId === from || (includeDeferred && binding.deferred)) {
        binding.turnId = to ?? binding.turnId;
        binding.deferred = to === undefined;
        binding.updatedAt = now;
        binding.revision++;
      }
      if (binding.turnId !== to || binding.deferred) continue;
      // Merge overlapping waits by moving the smaller group. The FIFO order
      // belongs to entries, independent of the order in which groups join.
      if (!target) {
        target = binding;
        continue;
      }
      const smaller = binding.members.size <= target.members.size ? binding : target;
      if (smaller === target) target = binding;
      for (const entry of smaller.members) {
        entry.receipt = snapshot(entry);
        entry.binding = target;
        entry.joinedRevision = target.revision;
        target.members.add(entry);
      }
      queue.bindings.delete(smaller);
    }
  }

  set(receipt: ReviewAdmission): void {
    let entry = this.receipts.get(receipt.pendingReviewId);
    if (entry && (entry.receipt.backend !== receipt.backend || entry.receipt.threadId !== receipt.threadId)) return;
    if (!accepts(entry?.receipt, receipt)) return;
    let queue = this.queue(receipt);
    if (!queue) {
      queue = { entries: [], head: 0, keys: new Map(), bindings: new Set() };
      this.threads.set(buildThreadIdentityKey(receipt.backend, receipt.threadId), queue);
    }
    if (!entry) {
      entry = { receipt, joinedRevision: 0 };
      this.receipts.set(receipt.pendingReviewId, entry);
      queue.entries.push(entry);
      if (receipt.idempotencyKey) {
        queue.keys.set(requestKey(receipt.idempotencyKey, receipt.agentRequestKey !== undefined), entry);
      }
    }
    if (entry.binding) {
      entry.binding.members.delete(entry);
      if (!entry.binding.members.size) queue.bindings.delete(entry.binding);
      entry.binding = undefined;
    }
    entry.receipt = receipt;
    if (receipt.status === "scheduled") {
      const deferred = receipt.awaitingTurnBoundary === true;
      let binding = Array.from(queue.bindings).find(item => item.turnId === receipt.invokingTurnId && item.deferred === deferred);
      if (!binding) {
        binding = { turnId: receipt.invokingTurnId, deferred, members: new Set(), revision: 0, updatedAt: receipt.updatedAt };
        queue.bindings.add(binding);
      }
      entry.binding = binding;
      entry.joinedRevision = binding.revision;
      binding.members.add(entry);
    }
    // Keep a claim at the head until it settles. A busy refusal can put it back.
    while (queue.head < queue.entries.length) {
      const head = queue.entries[queue.head]!.receipt.status;
      if (head === "scheduled" || head === "starting") break;
      queue.head++;
    }
    entry.onChange?.(receipt);
  }
}
