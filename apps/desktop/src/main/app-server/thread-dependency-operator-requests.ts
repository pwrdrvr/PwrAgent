import type { FederationRemoteTarget } from "@pwragent/shared/contracts/federation";
import {
  threadDependencyOperatorHolds,
  threadDependencyRequestShownOnPrerequisite,
  type ThreadDependency,
  type ThreadDependencyCondition,
  type ThreadDependencyOperatorRequest,
} from "@pwragent/shared/contracts/thread-dependencies";

/*
 * A hold on the operator is a request, and it has one home: the prerequisite
 * thread, where the operator can act on it. The wait on its owner stays the
 * only record. This module holds what an owner derives from it in memory:
 * which peers show requests on their own threads, which peers' waits ask for
 * something in this owner's threads, and when to tell a peer to look again.
 * See docs/thread-dependencies.md, "Holding a wait open".
 */

type ThreadRef = { backend: string; threadId: string };

const threadKey = (thread: ThreadRef): string => JSON.stringify([thread.backend, thread.threadId]);

/** What navigation rows need to know about peers, for one read of the rows. */
export type OperatorRequestScope = {
  /** Whether that machine shows requests on its own threads. */
  shownByPeer: (instanceId: string) => boolean;
  /** This owner's threads that a peer's wait has held on the operator. */
  threadsHeldByPeers: () => readonly ThreadRef[];
  /** What this owner's threads ask the operator for, for waits here and on peers. */
  requests: () => ThreadDependencyOperatorRequest[];
};

const LOCAL_ONLY: OperatorRequestScope = { shownByPeer: () => false, threadsHeldByPeers: () => [], requests: () => [] };
let scope = (): OperatorRequestScope => LOCAL_ONLY;

/** Registered by the owner composition root; without it only this machine's waits count. */
export function setOperatorRequestScope(next: (() => OperatorRequestScope | undefined) | undefined): void {
  scope = () => next?.() ?? LOCAL_ONLY;
}

/** The requests that this owner's own threads show. */
export function ownOperatorRequests(): ThreadDependencyOperatorRequest[] {
  return scope().requests();
}

/**
 * This owner's threads whose rows carry `dependencyBlocked`: each local
 * prerequisite thread that asks the operator for something, for a wait here
 * or on a peer, and a waiting thread only when no other thread shows its
 * request. Such a peer's thread is marked by its own owner.
 */
export function threadsWithOperatorRequests(
  held: readonly (ThreadRef & { condition: ThreadDependencyCondition })[],
  { shownByPeer, threadsHeldByPeers }: Pick<OperatorRequestScope, "shownByPeer" | "threadsHeldByPeers"> = scope(),
): ThreadRef[] {
  const threads = [
    ...held.flatMap(({ backend, threadId, condition }): ThreadRef[] => {
      if (!threadDependencyRequestShownOnPrerequisite(condition, shownByPeer)) return [{ backend, threadId }];
      return condition.target ? [] : [{ backend: condition.backend, threadId: condition.threadId }];
    }),
    ...threadsHeldByPeers(),
  ];
  return [...new Map(threads.map((thread) => [threadKey(thread), thread])).values()];
}

/**
 * Whether a peer shows requests on its threads. A peer that goes away keeps
 * the answer it last gave, so a brief disconnect does not move a request
 * between threads. One not reached since this owner started has none.
 */
export class PeerRequestSupport {
  private readonly known = new Map<string, boolean>();

  constructor(private readonly peers: () => readonly { instanceId: string; supported: boolean }[]) {}

  has(instanceId: string): boolean {
    return this.lookup()(instanceId);
  }

  /**
   * Answers for one pass over many waits. Listing peers reads storage, so a
   * pass lists them once, and only if it asks.
   */
  lookup(): (instanceId: string) => boolean {
    let listed = false;
    return (instanceId) => {
      if (!listed) for (const peer of this.peers()) this.known.set(peer.instanceId, peer.supported);
      listed = true;
      return this.known.get(instanceId) ?? false;
    };
  }

  /** A peer no longer trusted shows nothing, so its requests come back here. */
  forget(instanceId: string): void {
    this.known.delete(instanceId);
  }
}

/**
 * The peers' threads whose request one of this owner's waits changed: raised,
 * reworded, or ended with the hold, the mark or the wait. Their owners read
 * this owner's waits again when told. Seeded with the waits that already
 * hold, so ending one that predates this process still tells its owner.
 */
export class PeerRequestHints {
  /** Wait id to its held peer threads, each with what was asked. */
  private readonly held = new Map<string, Map<string, { target: FederationRemoteTarget; thread: ThreadRef; signature: string }>>();

  constructor(active: readonly ThreadDependency[] = []) {
    for (const dependency of active) this.changed(dependency);
  }

  changed(dependency: ThreadDependency): Array<{ target: FederationRemoteTarget; thread: ThreadRef }> {
    const next = new Map<string, { target: FederationRemoteTarget; thread: ThreadRef; signature: string }>();
    for (const { conditionIndex, condition, hold } of threadDependencyOperatorHolds(dependency)) {
      if (!condition.target) continue;
      const thread = { backend: condition.backend, threadId: condition.threadId };
      const key = JSON.stringify([condition.target.instanceId, threadKey(thread)]);
      next.set(key, { target: condition.target, thread,
        signature: `${next.get(key)?.signature ?? ""}${conditionIndex}:${hold.heldAt};` });
    }
    const previous = this.held.get(dependency.id);
    if (next.size) this.held.set(dependency.id, next);
    else this.held.delete(dependency.id);
    return [...new Set([...previous?.keys() ?? [], ...next.keys()])]
      .filter((key) => previous?.get(key)?.signature !== next.get(key)?.signature)
      .map((key) => {
        const { target, thread } = (next.get(key) ?? previous!.get(key))!;
        return { target, thread };
      });
  }
}

/** While changes to one peer keep coming, one call this often covers them all. */
export const PEER_CALL_GAP_MS = 150;
/** How long to leave a connected peer that did not answer, each time it does not. */
export const PEER_CALL_RETRY_MS = [2_000, 10_000, 30_000, 60_000, 300_000] as const;

/** Runs `task` after `ms`; the result cancels it. */
export type RunLater = (ms: number, task: () => void) => () => void;

const runLater: RunLater = (ms, task) => {
  const timer = setTimeout(task, ms);
  timer.unref();
  return () => clearTimeout(timer);
};

type PeerCall = {
  /** Asked for again since the running call started. */
  again: boolean;
  failures: number;
  running?: Promise<void>;
  /** Ends a gap after the last call. */
  resting?: Promise<void>;
  cancelRetry?: () => void;
};

/**
 * One call per peer at a time, for a call that covers every change before it.
 * The first change calls at once; the ones that follow within a gap share the
 * next call, so N changes in a burst do not cost N calls. A peer that is
 * connected and does not answer is called again, further apart each time: it
 * is told of a change once, and nothing else would repeat it before the peer
 * reconnects.
 */
export class PeerCalls {
  private readonly peers = new Map<string, PeerCall>();
  private stopped = false;

  constructor(private readonly options: {
    /** False when the peer did not answer. `wanted` turns false once the peer is forgotten. */
    call: (instanceId: string, wanted: () => boolean) => Promise<boolean>;
    connected: (instanceId: string) => boolean;
    later?: RunLater;
  }) {}

  /** Resolves when a call that covers this request has ended, without waiting for a retry. Never rejects. */
  request(instanceId: string): Promise<void> {
    if (this.stopped) return Promise.resolve();
    const peer = this.peers.get(instanceId) ?? { again: false, failures: 0 };
    this.peers.set(instanceId, peer);
    peer.failures = 0;
    return this.start(instanceId, peer);
  }

  forget(instanceId: string): void {
    this.peers.get(instanceId)?.cancelRetry?.();
    this.peers.delete(instanceId);
  }

  /**
   * The owner is closing its links. A call that is still out ends without
   * asking whether its peer is connected, and nothing calls a peer again.
   */
  stop(): void {
    this.stopped = true;
    for (const instanceId of [...this.peers.keys()]) this.forget(instanceId);
  }

  private start(instanceId: string, peer: PeerCall): Promise<void> {
    peer.cancelRetry?.();
    peer.cancelRetry = undefined;
    if (peer.running) peer.again = true;
    else peer.running = peer.resting ? peer.resting.then(() => this.run(instanceId, peer)) : this.run(instanceId, peer);
    return peer.running;
  }

  private async run(instanceId: string, peer: PeerCall): Promise<void> {
    const wanted = () => this.peers.get(instanceId) === peer;
    if (!wanted()) return;
    peer.again = false;
    const answered = await this.options.call(instanceId, wanted).catch(() => false);
    peer.running = undefined;
    if (!wanted()) return;
    const later = this.options.later ?? runLater;
    peer.resting = new Promise<void>((resolve) => { later(PEER_CALL_GAP_MS, resolve); }).then(() => {
      peer.resting = undefined;
      if (wanted() && !peer.running && !peer.cancelRetry) this.peers.delete(instanceId);
    });
    if (peer.again) return await this.start(instanceId, peer);
    const delay = answered || !this.options.connected(instanceId) ? undefined : PEER_CALL_RETRY_MS[peer.failures];
    if (delay === undefined) return;
    peer.failures += 1;
    peer.cancelRetry = later(delay, () => { void this.start(instanceId, peer); });
  }
}

/**
 * The waits on peers that ask the operator for something in this owner's
 * threads, as last read from each peer. A peer that goes away or does not
 * answer keeps its last reading: its silence is not the end of a request.
 * Memory only; after a restart each peer is read again when it connects.
 */
export class PeerOperatorRequests {
  private readonly byPeer = new Map<string, ThreadDependency[]>();
  private readonly reads: PeerCalls;

  constructor(private readonly options: {
    localInstanceId: () => string | undefined;
    /** One peer's active waits, or undefined when it did not answer. */
    read: (instanceId: string) => Promise<ThreadDependency[] | undefined>;
    /** Threads whose request appeared, changed or ended, each with a wait behind it. */
    changed: (threads: readonly (ThreadRef & { dependencyId: string })[]) => void | Promise<void>;
    /** A reading that could not be applied. `refresh` runs unawaited, so it never rejects. */
    failed?: (error: unknown) => void;
    /** Whether a peer that did not answer is still there to ask again. */
    connected?: (instanceId: string) => boolean;
    later?: RunLater;
  }) {
    this.reads = new PeerCalls({
      connected: options.connected ?? (() => false),
      later: options.later,
      call: async (instanceId, wanted) => {
        const active = await options.read(instanceId);
        if (!active) return false;
        if (wanted()) await this.apply(instanceId, active).catch((error: unknown) => options.failed?.(error));
        return true;
      },
    });
  }

  has(instanceId: string): boolean {
    return this.byPeer.has(instanceId);
  }

  threads(): ThreadRef[] {
    const threads = new Map<string, ThreadRef>();
    for (const instanceId of this.byPeer.keys()) {
      for (const [key, { thread }] of this.requestsOf(instanceId)) threads.set(key, thread);
    }
    return [...threads.values()];
  }

  /** The held waits last read from peers outside `answered`: away, or connected and silent. */
  lastSeen(answered: ReadonlySet<string>): Array<{ dependency: ThreadDependency; owner: FederationRemoteTarget }> {
    return [...this.byPeer].flatMap(([instanceId, dependencies]) => answered.has(instanceId) ? []
      : dependencies.map((dependency) => ({ dependency, owner: { scope: "remote" as const, instanceId } })));
  }

  /** Reads one peer again, as `PeerCalls` does. */
  refresh(instanceId: string): Promise<void> {
    return this.reads.request(instanceId);
  }

  /** Ends the reads. What each peer asked for last stays readable. */
  stop(): void {
    this.reads.stop();
  }

  /** A peer this owner no longer trusts keeps nothing here. */
  async forget(instanceId: string): Promise<void> {
    this.reads.forget(instanceId);
    await this.apply(instanceId, []);
  }

  private async apply(instanceId: string, active: readonly ThreadDependency[]): Promise<void> {
    const previous = this.requestsOf(instanceId);
    const held = active.filter((dependency) => threadDependencyOperatorHolds(dependency)
      .some(({ condition }) => this.namesThreadHere(condition)));
    if (held.length) this.byPeer.set(instanceId, held);
    else this.byPeer.delete(instanceId);
    const next = this.requestsOf(instanceId);
    const changed = [...new Map([...previous, ...next])]
      .filter(([key]) => previous.get(key)?.signature !== next.get(key)?.signature)
      .map(([, { thread, dependencyId }]) => ({ ...thread, dependencyId }));
    if (changed.length) await this.options.changed(changed);
  }

  private namesThreadHere(condition: ThreadDependencyCondition): boolean {
    const local = this.options.localInstanceId();
    return local !== undefined && condition.target?.instanceId === local;
  }

  private requestsOf(instanceId: string): Map<string, { thread: ThreadRef; dependencyId: string; signature: string }> {
    const requests = new Map<string, { thread: ThreadRef; dependencyId: string; signature: string }>();
    for (const dependency of this.byPeer.get(instanceId) ?? []) {
      for (const { conditionIndex, condition, hold } of threadDependencyOperatorHolds(dependency)) {
        if (!this.namesThreadHere(condition)) continue;
        const thread = { backend: condition.backend, threadId: condition.threadId };
        const key = threadKey(thread);
        requests.set(key, { thread, dependencyId: dependency.id,
          signature: `${requests.get(key)?.signature ?? ""}${dependency.id}:${conditionIndex}:${hold.heldAt};` });
      }
    }
    return requests;
  }
}
