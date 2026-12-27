import type { AgentEvent } from "@pwragent/shared/contracts/agent";
import {
  groupThreadDependencyOperatorRequests,
  THREAD_DEPENDENCY_REQUESTS_FEDERATION_CAPABILITY,
  threadDependencyOperatorHolds,
  type ThreadDependency,
} from "@pwragent/shared/contracts/thread-dependencies";
import type { ThreadTodoService } from "../thread-todos/thread-todo-service";
import {
  hintPeerRequestChange, readPeerActiveDependencies, type ThreadDependenciesFederationRuntime,
} from "./thread-dependencies-federation";
import { dependencyHoldCardPrefix, dependencyHoldCards } from "./thread-dependency-hold-cards";
import {
  PeerCalls, PeerOperatorRequests, PeerRequestHints, PeerRequestSupport, type OperatorRequestScope, type RunLater,
} from "./thread-dependency-operator-requests";

type RequestUpdate = { backend: string; threadId: string; dependencyId: string };
type HoldCardSync = Parameters<ThreadTodoService["syncDependencyHoldCards"]>[0];

/**
 * One owner's side of requests to the operator: it reads what its peers'
 * waits ask for in this owner's threads, tells peers when its own waits ask
 * for something in theirs, and keeps the "Waiting on you" cards for requests
 * that no prerequisite thread shows. See docs/thread-dependencies.md,
 * "Requests to the operator".
 */
export class OperatorRequestOwner {
  private readonly peerRequests: PeerOperatorRequests;
  private readonly support: PeerRequestSupport;
  private hints?: PeerRequestHints;
  private readonly hintCalls: PeerCalls;
  /** The latest change to tell each peer about. */
  private readonly toHint = new Map<string, ReturnType<PeerRequestHints["changed"]>[number]>();
  /** Whether each peer showed requests when this owner last gave its own a home. */
  private readonly homed = new Map<string, boolean>();
  private stopped = false;
  private knownInstanceId?: string;

  constructor(private readonly options: {
    runtime: () => ThreadDependenciesFederationRuntime;
    localInstanceId: () => string | undefined;
    /** This owner's waits that have not ended. */
    active: () => ThreadDependency[];
    /** One of this owner's waits as stored now. */
    current: (dependency: ThreadDependency) => ThreadDependency | undefined;
    todos: () => Pick<ThreadTodoService, "findByDependency" | "syncDependencyHoldCards">;
    placement: (dependency: ThreadDependency) => Promise<Pick<HoldCardSync["desired"][number], "cwd" | "sourceProject">>;
    /** Windows and peers read this thread's row and list again. */
    publish: (update: RequestUpdate) => Promise<void>;
    warn: (message: string, details: Record<string, unknown>) => void;
    later?: RunLater;
  }) {
    const connected = (instanceId: string) =>
      options.runtime().connectedPeerTargets().some(({ target }) => target.instanceId === instanceId);
    this.hintCalls = new PeerCalls({
      connected, later: options.later,
      call: async (instanceId) => {
        const change = this.toHint.get(instanceId);
        return !change || await hintPeerRequestChange(options.runtime(), change, this.localInstanceId());
      },
    });
    this.peerRequests = new PeerOperatorRequests({
      localInstanceId: () => this.localInstanceId(),
      read: (instanceId) => readPeerActiveDependencies(options.runtime(), instanceId),
      changed: (threads) => this.publish(threads),
      connected, later: options.later,
      failed: (error) => options.warn("peer operator requests not applied", { error: String(error) }),
    });
    this.support = new PeerRequestSupport(() => this.stopped ? [] : options.runtime().connectedPeerTargets().map(({ target, capabilities }) => ({
      instanceId: target.instanceId, supported: capabilities.includes(THREAD_DEPENDENCY_REQUESTS_FEDERATION_CAPABILITY),
    })));
  }

  private localInstanceId(): string | undefined {
    if (!this.stopped) this.knownInstanceId = this.options.localInstanceId();
    return this.knownInstanceId;
  }

  /** What one read of the navigation rows sees of peers. */
  scope(): OperatorRequestScope {
    return {
      shownByPeer: this.support.lookup(), threadsHeldByPeers: () => this.peerRequests.threads(),
      requests: () => groupThreadDependencyOperatorRequests([
        ...this.options.active().map((dependency) => ({ dependency })),
        ...this.lastSeen(new Set()).map(({ dependency, owner }) => ({ dependency, instanceId: owner.instanceId })),
      ], this.localInstanceId()).filter(({ instanceId }) => !instanceId),
    };
  }

  /** Held waits of the peers outside `answered`, as last read. */
  readonly lastSeen = (answered: ReadonlySet<string>): ReturnType<PeerOperatorRequests["lastSeen"]> =>
    this.peerRequests.lastSeen(answered);

  /** Before the first change, so ending a wait that already holds tells its peer. */
  seed(active: readonly ThreadDependency[]): void {
    this.hints = new PeerRequestHints(active);
  }

  /** A `marked_done` wait here changed: a hold on the operator was raised, lifted, or ended with the wait. */
  async dependencyChanged(dependency: ThreadDependency): Promise<void> {
    await this.syncCards(dependency);
    for (const change of this.hints?.changed(dependency) ?? []) {
      this.toHint.set(change.target.instanceId, change);
      void this.hintCalls.request(change.target.instanceId);
    }
  }

  /** That peer's waits may ask for something else now. */
  refresh(instanceId: string): Promise<void> {
    return this.peerRequests.refresh(instanceId);
  }

  /** A request here may have ended on the peer that sent this. */
  handlePeerEvent(event: AgentEvent): void {
    const target = event.federationTarget;
    if (target?.scope !== "remote" || !this.peerRequests.has(target.instanceId)) return;
    const { notification } = event;
    if (notification.method === "thread/dependencies/updated"
      || (notification.method === "navigation/invalidated" && notification.params.sourceMethod === "thread/dependencies/updated")) {
      void this.refresh(target.instanceId);
    }
  }

  /**
   * A peer connected: read what its waits ask for in this owner's threads,
   * and give this owner's held waits on its threads the right home, since
   * only now is it known whether that machine shows requests.
   */
  async peerConnected(instanceId: string): Promise<void> {
    // A peer slow to list its waits does not keep this owner's from their home.
    await Promise.all([this.peerRequests.refresh(instanceId), this.rehome(instanceId)]);
  }

  /** A peer this owner no longer trusts asks for nothing here, and shows nothing for it. */
  async peerRevoked(instanceId: string): Promise<void> {
    this.support.forget(instanceId);
    this.hintCalls.forget(instanceId);
    this.toHint.delete(instanceId);
    await this.peerRequests.forget(instanceId);
    await this.rehome(instanceId);
  }

  /**
   * Before the runtime behind the calls goes away: ends them and their
   * retries, and never reads `runtime` again. Rows and cards still change
   * while the app server drains, so they go by what was last known of each peer.
   */
  stop(): void {
    this.stopped = true;
    this.hintCalls.stop();
    this.peerRequests.stop();
  }

  /**
   * Once that peer starts or stops showing requests, this owner's waits on it
   * show theirs elsewhere. A peer that only came back changes nothing.
   */
  private async rehome(instanceId: string): Promise<void> {
    const shown = this.support.has(instanceId);
    if (this.homed.get(instanceId) === shown) return;
    this.homed.set(instanceId, shown);
    const waits = this.options.active().filter((dependency) =>
      threadDependencyOperatorHolds(dependency).some(({ condition }) => condition.target?.instanceId === instanceId));
    for (const dependency of waits) await this.syncCards(dependency);
    await this.publish(waits.map(({ backend, threadId, id }) => ({ backend, threadId, dependencyId: id })));
  }

  private async publish(updates: readonly RequestUpdate[]): Promise<void> {
    const distinct = new Map(updates.map((update) => [JSON.stringify([update.backend, update.threadId]), update]));
    for (const update of distinct.values()) await this.options.publish(update);
  }

  /**
   * Raises a Waiting on you card for each prerequisite this wait holds on the
   * operator that no prerequisite thread shows, and withdraws the wait's other
   * open ones. A card is a courtesy on top of the wait, so a failure is
   * logged and never stops the wait.
   */
  private async syncCards(dependency: ThreadDependency): Promise<void> {
    try {
      const wanted = () => dependencyHoldCards(this.options.current(dependency) ?? { ...dependency, status: "cancelled" },
        this.support.lookup());
      const todos = this.options.todos();
      // Only a card still to raise needs the thread's workspace.
      const placement = wanted().some((card) => !todos.findByDependency(card.dependencyId))
        ? await this.options.placement(dependency).catch(() => ({}))
        : {};
      todos.syncDependencyHoldCards({
        backend: dependency.backend, threadId: dependency.threadId,
        dependencyPrefix: dependencyHoldCardPrefix(dependency.id),
        // Asked again: the hold can end, or its thread's machine connect, during the read above.
        desired: wanted().map((card) => ({ ...card, ...placement })),
      });
    } catch (error) {
      this.options.warn("Continue After hold card sync failed", { threadId: dependency.threadId, error: String(error) });
    }
  }
}
