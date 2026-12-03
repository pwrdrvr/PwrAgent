import type { AgentEvent } from "@pwragent/shared/contracts/agent";
import type { FederationInstanceId, FederationThreadSelection } from "@pwragent/shared/contracts/federation";
import { buildThreadIdentityKey } from "@pwragent/shared/contracts/navigation";

/** A subscriber selects either every transcript or an explicit list of threads. */
export class TranscriptSubscribers {
  private readonly byThread = new Map<string | undefined, Set<FederationInstanceId>>();

  update(peer: FederationInstanceId, selection: FederationThreadSelection, watching: boolean): void {
    if (selection.kind === "all") {
      this.updateKey(peer, undefined, watching);
    } else {
      for (const { backend, threadId } of selection.threads) {
        this.updateKey(peer, buildThreadIdentityKey(backend, threadId), watching);
      }
    }
  }

  private updateKey(peer: FederationInstanceId, key: string | undefined, watching: boolean): void {
    const current = this.byThread.get(key);
    if (watching) {
      if (current) current.add(peer);
      else this.byThread.set(key, new Set([peer]));
    } else if (current) {
      current.delete(peer);
      if (current.size === 0) this.byThread.delete(key);
    }
  }

  clear(): void {
    this.byThread.clear();
  }

  private forThread(event: AgentEvent) {
    const params = event.notification.params as { threadId?: string; thread?: { id?: string } } | undefined;
    const id = typeof params?.threadId === "string" ? params.threadId : params?.thread?.id;
    return typeof id === "string" && id ? this.byThread.get(buildThreadIdentityKey(event.backend, id)) : undefined;
  }

  private forNoticeOwner(event: AgentEvent) {
    const owner = event.errorNoticeContext;
    return owner && this.byThread.get(buildThreadIdentityKey(owner.backend, owner.threadId));
  }

  wantsDelta(event: AgentEvent): boolean {
    return this.byThread.size > 0
      && (this.byThread.has(undefined) || !!this.forThread(event) || !!this.forNoticeOwner(event));
  }

  *forDelta(event: AgentEvent): IterableIterator<FederationInstanceId> {
    const all = this.byThread.get(undefined);
    if (all) yield* all;
    const direct = this.forThread(event);
    if (direct) yield* direct;
    const owner = this.forNoticeOwner(event);
    if (owner && owner !== direct) {
      for (const peer of owner) {
        if (!direct?.has(peer)) yield peer;
      }
    }
  }
}
