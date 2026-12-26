import { threadTurnError } from "@pwragent/shared/turn-error";
import { isAppServerBackendKind } from "@pwragent/shared/contracts/navigation";
import type { AppServerThreadTurnMetadata } from "@pwragent/shared/contracts/normalized-app-server";
import type { CausalMessagingContext } from "@pwragent/shared/messaging-causal-context";
import type {
  FederationCapability,
  FederationRemoteTarget,
  FederationTarget,
} from "@pwragent/shared/contracts/federation";
import type {
  DependencyTurnSnapshot,
  ThreadDependencyCondition,
  ManageThreadDependenciesRequest,
  ManageThreadDependenciesResponse,
  ThreadDependency,
} from "@pwragent/shared/contracts/thread-dependencies";
import type { DependencyPrerequisiteNoticeWait } from "@pwragent/shared/contracts/thread-system-messages";
import {
  THREAD_DEPENDENCIES_FEDERATION_CAPABILITY,
  THREAD_DEPENDENCY_HOLD_BLOCKERS,
  THREAD_DEPENDENCY_HOLD_NOTE_MAX_LENGTH,
  THREAD_DEPENDENCY_HOLDS_FEDERATION_CAPABILITY,
  THREAD_DEPENDENCY_MARK_DONE_NOTE_MAX_LENGTH,
  THREAD_DEPENDENCY_NOTICES_FEDERATION_CAPABILITY,
  THREAD_DEPENDENCY_PROVENANCE_FEDERATION_CAPABILITY,
  THREAD_DEPENDENCY_REQUESTS_FEDERATION_CAPABILITY,
  parseThreadDependencyMarkDoneCaller,
  resolveThreadDependencyMarkDoneIndex,
  threadDependencyCiRunOutcomes,
} from "@pwragent/shared/contracts/thread-dependencies";

/** What a viewer hears when a contact's create would reach an owner that drops the contact. */
export const THREAD_DEPENDENCY_PROVENANCE_UNSUPPORTED_MESSAGE =
  "Update PwrAgent on the owning instance to register a wait there from a messaging contact's turn.";

/** What a viewer hears when a hold would reach an owner that cannot record it. */
export const THREAD_DEPENDENCY_HOLDS_UNSUPPORTED_MESSAGE =
  "Update PwrAgent on the owning instance to record why its wait is held. Until then, say why in this thread's reply.";

/** What a viewer hears when the owning instance cannot manage Continue After for it. */
export const THREAD_DEPENDENCIES_UNSUPPORTED_MESSAGE =
  "Update PwrAgent on the owning instance to use Continue After on its threads from here.";

/** The federation runtime calls Continue After makes across machines. */
export type ThreadDependenciesFederationRuntime = {
  connectedPeerTargets(): Array<{ target: FederationRemoteTarget; capabilities: FederationCapability[] }>;
  remoteTargetSupportsCapability(target: FederationRemoteTarget, capability: FederationCapability): boolean;
  remoteBackend(target: FederationRemoteTarget): {
    manageThreadDependencies?(request: ManageThreadDependenciesRequest & { provenance?: CausalMessagingContext }): Promise<ManageThreadDependenciesResponse>;
  };
};

// The viewer selects the owner. The owner never forwards that selection.
const REQUEST_FIELDS = {
  action: true, backend: true, threadId: true, turnId: true, compareTurnIds: true, conditions: true, mode: true,
  onFailure: true, continuation: true, deliver: true, handoff: true, steps: true, holdMerge: true,
  dependencyId: true, dependencyIds: true, conditionIndex: true, note: true, blockedOn: true, pullRequest: true,
  repeat: true, wakeOn: true, coalesceWindowMs: true, includeActivity: true, includeHistory: true, limit: true, brief: true, federationTarget: false,
} satisfies Record<keyof ManageThreadDependenciesRequest, boolean>;
const FIELDS = Object.entries(REQUEST_FIELDS).filter(([, forward]) => forward).map(([field]) => field);

/**
 * The messaging contact a peer's create carries. It can only narrow the
 * wait: without it the owner would run the wait as the peer. A source must
 * name its messaging owner, which authorizes the contact's tool calls; a
 * malformed one is ambiguous, never dropped.
 */
export function readFederationThreadDependencyProvenance(value: unknown): CausalMessagingContext {
  const provenance = value && typeof value === "object" ? (value as { provenance?: unknown }).provenance : undefined;
  if (provenance === undefined) return {};
  const { causalMessagingSource: source, causalMessagingAmbiguous: ambiguous } = provenance && typeof provenance === "object"
    ? provenance as Record<string, unknown> : {};
  if (ambiguous === undefined && source === undefined) return {};
  if (ambiguous !== undefined || !source || typeof source !== "object") return { causalMessagingAmbiguous: true };
  const { ownerId, requestId, surfaceSelector, instanceId, connectionId } = source as Record<string, unknown>;
  if (typeof ownerId !== "string" || typeof requestId !== "string" || typeof instanceId !== "string" || !instanceId
    || (surfaceSelector !== undefined && typeof surfaceSelector !== "string")
    || (connectionId !== undefined && typeof connectionId !== "string")) return { causalMessagingAmbiguous: true };
  return { causalMessagingSource: {
    ownerId, requestId, instanceId,
    ...(surfaceSelector !== undefined ? { surfaceSelector } : {}),
    ...(connectionId !== undefined ? { connectionId } : {}),
  } };
}

/**
 * The owner's copy of a peer's request. Only the named fields cross; the
 * federation target never does. The owner validates the rest as it would a
 * local request.
 */
export function readFederationThreadDependenciesRequest(value: unknown): ManageThreadDependenciesRequest | undefined {
  if (!value || typeof value !== "object") return undefined;
  const request = value as Record<string, unknown>;
  if (!["create", "list", "cancel", "dismiss", "active", "mark_done", "hold", "record_notice", "check_notices", "read_turn"].includes(request.action as string)) return undefined;
  const owned: Record<string, unknown> = {};
  for (const field of FIELDS) if (request[field] !== undefined) owned[field] = request[field];
  return owned as ManageThreadDependenciesRequest;
}

function supports(runtime: ThreadDependenciesFederationRuntime, target: FederationRemoteTarget): boolean {
  return runtime.remoteTargetSupportsCapability(target, THREAD_DEPENDENCIES_FEDERATION_CAPABILITY)
    && runtime.remoteTargetSupportsCapability(target, "turn_control");
}

/**
 * Sends a request about a peer's thread to that peer. An owner without the
 * capability, or one that does not grant turn control, gets no request.
 */
export async function manageRemoteThreadDependencies(
  request: ManageThreadDependenciesRequest,
  target: FederationRemoteTarget,
  viewerInstanceId: string | undefined,
  runtime: ThreadDependenciesFederationRuntime,
  provenance: CausalMessagingContext = {},
  actor?: string,
): Promise<ManageThreadDependenciesResponse> {
  const remote = runtime.remoteBackend(target);
  if (!supports(runtime, target) || !remote.manageThreadDependencies) throw new Error(THREAD_DEPENDENCIES_UNSUPPORTED_MESSAGE);
  let owned = readFederationThreadDependenciesRequest(request);
  if (!owned) throw new Error("Unknown Continue After action.");
  // Only a create stores its requester; an older owner would drop the
  // contact and run the wait as this peer.
  const causal = owned.action === "create" && Boolean(provenance.causalMessagingSource || provenance.causalMessagingAmbiguous);
  if (causal && !runtime.remoteTargetSupportsCapability(target, THREAD_DEPENDENCY_PROVENANCE_FEDERATION_CAPABILITY)) {
    throw new Error(THREAD_DEPENDENCY_PROVENANCE_UNSUPPORTED_MESSAGE);
  }
  // An older owner rejects the action outright; say what to do instead.
  if (owned.action === "hold" && !runtime.remoteTargetSupportsCapability(target, THREAD_DEPENDENCY_HOLDS_FEDERATION_CAPABILITY)) {
    throw new Error(THREAD_DEPENDENCY_HOLDS_UNSUPPORTED_MESSAGE);
  }
  // A remote caller omitting conditionIndex resolves against the owner's
  // active wait using full remote thread identity (viewer instanceId +
  // backend + threadId) — or operator default for explicit remote operator
  // calls — before any mutation crosses the wire.
  if ((owned.action === "mark_done" || owned.action === "hold")
    && owned.conditionIndex === undefined
    && actor !== undefined
    && typeof owned.dependencyId === "string" && owned.dependencyId.trim().length > 0
    && owned.backend !== undefined
    && typeof owned.threadId === "string" && owned.threadId.trim().length > 0) {
    const note = typeof owned.note === "string" ? owned.note.trim() : "";
    if (owned.action === "hold") {
      if (!note) throw new Error("note is required: say what this prerequisite is waiting for.");
      if (note.length > THREAD_DEPENDENCY_HOLD_NOTE_MAX_LENGTH) {
        throw new Error(`note is at most ${THREAD_DEPENDENCY_HOLD_NOTE_MAX_LENGTH} characters.`);
      }
      if (owned.blockedOn !== undefined && !THREAD_DEPENDENCY_HOLD_BLOCKERS.includes(owned.blockedOn)) {
        throw new Error(`blockedOn must be ${THREAD_DEPENDENCY_HOLD_BLOCKERS.map((value) => `"${value}"`).join(" or ")}.`);
      }
    } else if (note.length > THREAD_DEPENDENCY_MARK_DONE_NOTE_MAX_LENGTH) {
      throw new Error(`note is at most ${THREAD_DEPENDENCY_MARK_DONE_NOTE_MAX_LENGTH} characters.`);
    }
    const remoteViewerInstanceId = viewerInstanceId?.trim();
    const caller = actor === "operator"
      ? { kind: "operator" as const }
      : remoteViewerInstanceId
        ? parseThreadDependencyMarkDoneCaller(actor, remoteViewerInstanceId)
        : { kind: "peer" as const };
    const listed = await remote.manageThreadDependencies({
      action: "list",
      backend: owned.backend,
      threadId: owned.threadId.trim(),
      includeHistory: false,
      brief: true,
    });
    const targetWait = listed.dependencies.find((item) => item.id === owned!.dependencyId);
    if (!targetWait || (targetWait.status !== "waiting" && targetWait.status !== "ready")) {
      throw new Error(owned.action === "hold"
        ? "This wait is no longer active. The hold was not recorded."
        : "This wait is no longer active. The report was not recorded.");
    }
    const selected = resolveThreadDependencyMarkDoneIndex(targetWait, undefined, { action: owned.action, caller });
    if (!selected.ok) throw new Error(selected.message);
    owned = { ...owned, conditionIndex: selected.index };
  }
  return qualifyPeerDependentOwners(
    await remote.manageThreadDependencies(causal ? { ...owned, provenance } : owned), target, viewerInstanceId);
}

/**
 * The owner relays the waits its own peers keep on its thread, named from
 * the owner. From the viewer, the owner's peer is that peer, unless it is
 * the viewer itself.
 */
export function qualifyPeerDependentOwners(
  response: ManageThreadDependenciesResponse,
  owner: FederationRemoteTarget,
  viewerInstanceId: string | undefined,
): ManageThreadDependenciesResponse {
  if (!response.peerDependents?.length) return response;
  return {
    ...response,
    peerDependents: response.peerDependents.map((entry) => ({
      ...entry,
      owner: entry.owner.scope === "remote"
        ? entry.owner.instanceId === viewerInstanceId ? { scope: "local" } satisfies FederationTarget : entry.owner
        : owner,
    })),
  };
}

/** How long one peer may take to list its waits before it is left out. */
export const PEER_ACTIVE_TIMEOUT_MS = 3_000;
/** Share a burst of window reads without retaining a peer's snapshot for long. */
export const PEER_ACTIVE_CACHE_MS = 1_000;

function withinPeerTimeout<T>(request: Promise<T>, message: string, { ref = true } = {}): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(message)), PEER_ACTIVE_TIMEOUT_MS);
    if (!ref) timer.unref();
  });
  return Promise.race([request, timeout]).finally(() => clearTimeout(timer));
}

const TURN_FIELDS = {
  id: true, status: true, error: false, rootTurnId: false, startedAt: false, completedAt: false, durationMs: false,
} satisfies Record<keyof AppServerThreadTurnMetadata, boolean>;
const turnKeys = Object.entries(TURN_FIELDS).filter(([, forward]) => forward).map(([field]) => field);
const turnStatuses = {
  completed: true, failed: true, interrupted: true, cancelled: true, in_progress: true,
} satisfies Record<NonNullable<AppServerThreadTurnMetadata["status"]>, true>;

function validId(value: unknown): value is string {
  return typeof value === "string" && Boolean(value.trim()) && value.length <= 2000;
}

/** Same projection on both sides of the wire. Never pass through a replay entry. */
export function dependencyTurnSnapshot(value: DependencyTurnSnapshot | undefined): DependencyTurnSnapshot {
  const invalid = "Invalid Continue After turn snapshot from the owning instance.";
  if (!value || !Array.isArray(value.turns)
    || (value.activeTurnId !== undefined && !validId(value.activeTurnId))
    || (value.ended !== undefined && value.ended !== "settled" && value.ended !== "archived")) throw new Error(invalid);
  const turns = value.turns.map((turn) => {
    if (!validId(turn?.id) || (turn.status !== undefined
      && (typeof turn.status !== "string" || !Object.hasOwn(turnStatuses, turn.status)))) throw new Error(invalid);
    const projected = Object.fromEntries(turnKeys.filter((field) => Object.hasOwn(turn, field))
      .map((field) => [field, turn[field as keyof typeof turn]])) as DependencyTurnSnapshot["turns"][number];
    // Bind the error to the projected turn. Never forward arbitrary provider details.
    if (turn.status === "failed" && typeof turn.error?.message === "string") {
      projected.error = threadTurnError(turn.id, {
        ...turn.error, message: turn.error.message.slice(0, 1024),
      }, turn.error.occurredAt);
    }
    return projected;
  });
  if (value.ancestors !== undefined && (!Array.isArray(value.ancestors) || value.ancestors.length > 32)) throw new Error(invalid);
  const ancestors = value.ancestors?.map((ancestor) => {
    if (typeof ancestor?.backend !== "string" || !isAppServerBackendKind(ancestor.backend) || !validId(ancestor.threadId)) {
      throw new Error(invalid);
    }
    return { backend: ancestor.backend, threadId: ancestor.threadId };
  });
  return { turns, activeTurnId: value.activeTurnId, ended: value.ended, ancestors } satisfies { [K in keyof Required<DependencyTurnSnapshot>]: DependencyTurnSnapshot[K] };
}

export async function readRemoteDependencyTurn(
  runtime: ThreadDependenciesFederationRuntime & { connectedOwnerGrants(instanceId: string): readonly FederationCapability[] | undefined },
  condition: ThreadDependencyCondition,
  brief = false,
  compareTurnIds?: string[],
): Promise<DependencyTurnSnapshot> {
  const { target, backend, threadId, turnId } = condition;
  const grants = target && runtime.connectedOwnerGrants(target.instanceId);
  if (!target || !grants) throw new Error(`Continue After peer ${target?.instanceId} is unknown or disconnected.`);
  if (!grants.includes("thread_dependency_turns_v1")) throw new Error("Update PwrAgent on the prerequisite's owner to wait on its turns.");
  if (!grants.includes("event_subscriptions") || !grants.includes("thread_navigation") || !grants.includes("turn_control")) {
    throw new Error("Remote turn waits require event subscriptions, thread navigation and turn control on the prerequisite's owner.");
  }
  const response = await withinPeerTimeout(manageRemoteThreadDependencies({
    action: "read_turn", backend, threadId, ...(turnId ? { turnId } : {}), ...(brief ? { brief: true } : {}),
    ...(compareTurnIds?.length ? { compareTurnIds } : {}),
  }, target, undefined, runtime), "The peer did not answer the Continue After turn read in time.");
  return dependencyTurnSnapshot(response.turnSnapshot);
}

/** One runtime's peer snapshots, including requests still within their timeout. */
export function createPeerActiveDependencyCollector(
  runtime: ThreadDependenciesFederationRuntime,
  now: () => number = Date.now,
) {
  /** Undefined: the peer did not answer. Its waits are unknown, not ended. */
  const entries = new Map<string, { promise: Promise<ThreadDependency[] | undefined>; expiresAt?: number }>();
  const snapshot = (target: FederationRemoteTarget): Promise<ThreadDependency[] | undefined> => {
    const cached = entries.get(target.instanceId);
    if (cached && (cached.expiresAt === undefined || now() < cached.expiresAt)) return cached.promise;
    // Cache the promise before starting the RPC so all callers share
    // slow peers too. A failed peer is briefly cached as absent.
    const next: { promise: Promise<ThreadDependency[] | undefined>; expiresAt?: number } = {
      promise: Promise.resolve().then(async () => {
        const remote = runtime.remoteBackend(target);
        if (!remote.manageThreadDependencies) return undefined;
        // A background snapshot can outlive its transport during shutdown.
        // Keep the deadline while the owner runs, but let an idle owner exit.
        const response = await withinPeerTimeout(
          remote.manageThreadDependencies({ action: "active" }),
          "The peer did not list its waits in time.",
          { ref: false },
        );
        return response.dependencies;
      }).catch(() => undefined).then((dependencies) => {
        // An invalidation detaches this entry. Its late reply cannot
        // put an older snapshot back into the cache.
        next.expiresAt = now() + PEER_ACTIVE_CACHE_MS;
        return dependencies;
      }),
    };
    entries.set(target.instanceId, next);
    return next.promise;
  };
  return {
    /**
     * One connected peer's active registrations, or undefined when it did
     * not answer. It is asked twice: a reader is told once that something
     * changed, so one lost reply would hide that until the peer reconnects.
     */
    async read(instanceId: string): Promise<ThreadDependency[] | undefined> {
      for (let attempt = 0; attempt < 2; attempt += 1) {
        const peer = runtime.connectedPeerTargets().find((entry) => entry.target.instanceId === instanceId);
        if (!peer || !supports(runtime, peer.target)) return undefined;
        const reply = snapshot(peer.target);
        const entry = entries.get(instanceId);
        const dependencies = await reply;
        if (dependencies) return dependencies;
        if (entries.get(instanceId) === entry) entries.delete(instanceId);
      }
      return undefined;
    },
    invalidate(instanceId?: string): void {
      if (instanceId === undefined) entries.clear();
      else entries.delete(instanceId);
    },
    /**
     * `onlyInstanceId` asks that one peer alone, as a reconnect does.
     * `lastSeen` stands in for the peers that did not answer.
     */
    async collect(onlyInstanceId?: string, lastSeen?: LastSeenPeerDependencies): Promise<PeerDependencyEntry[]> {
      // Recheck connectivity and grants even when a snapshot is cached.
      const peers = runtime.connectedPeerTargets().filter((peer) => supports(runtime, peer.target));
      const connected = new Set(peers.map((peer) => peer.target.instanceId));
      for (const instanceId of entries.keys()) if (!connected.has(instanceId)) entries.delete(instanceId);
      const asked = onlyInstanceId === undefined ? peers : peers.filter((peer) => peer.target.instanceId === onlyInstanceId);
      const answered = new Set<string>();
      const results = await Promise.allSettled(asked.map(async ({ target }) => {
        const dependencies = await snapshot(target);
        if (dependencies) answered.add(target.instanceId);
        return (dependencies ?? []).map((dependency) => ({ dependency, owner: target }));
      }));
      return [...results.flatMap((result) => result.status === "fulfilled" ? result.value : []), ...lastSeen?.(answered) ?? []];
    },
  };
}

type PeerDependencyEntry = { dependency: ThreadDependency; owner: FederationRemoteTarget };
/** What a caller last read from the peers outside `answered`. */
type LastSeenPeerDependencies = (answered: ReadonlySet<string>) => PeerDependencyEntry[];

const peerActiveCollectors = new WeakMap<ThreadDependenciesFederationRuntime, ReturnType<typeof createPeerActiveDependencyCollector>>();

/** Drop a changed owner's snapshot before windows react to its event. */
export function invalidatePeerActiveDependencies(runtime: ThreadDependenciesFederationRuntime, instanceId?: string): void {
  peerActiveCollectors.get(runtime)?.invalidate(instanceId);
}

/**
 * Every capable peer's active registrations, named by owner. Window `active`
 * and per-thread `list` reads share the same short-lived snapshots. A peer
 * that fails or times out is left out, so it cannot hold up local chips,
 * unless `lastSeen` still knows waits of its own.
 */
export async function collectPeerActiveDependencies(
  runtime: ThreadDependenciesFederationRuntime,
  onlyInstanceId?: string,
  lastSeen?: LastSeenPeerDependencies,
): Promise<PeerDependencyEntry[]> {
  return await peerActiveCollector(runtime).collect(onlyInstanceId, lastSeen);
}

/**
 * One peer's active registrations from the same snapshots, or undefined when
 * it is away or did not answer: a reader that keeps what it last saw must
 * not take silence for "no waits".
 */
export async function readPeerActiveDependencies(
  runtime: ThreadDependenciesFederationRuntime,
  instanceId: string,
): Promise<ThreadDependency[] | undefined> {
  return await peerActiveCollector(runtime).read(instanceId);
}

function peerActiveCollector(runtime: ThreadDependenciesFederationRuntime): ReturnType<typeof createPeerActiveDependencyCollector> {
  let collector = peerActiveCollectors.get(runtime);
  if (!collector) {
    collector = createPeerActiveDependencyCollector(runtime);
    peerActiveCollectors.set(runtime, collector);
  }
  return collector;
}

/** Adds the waits other machines keep on this machine's thread. */
export async function appendPeerDependents(
  response: ManageThreadDependenciesResponse,
  thread: { backend: string; threadId: string },
  localInstanceId: string | undefined,
  runtime: ThreadDependenciesFederationRuntime,
  /** Held waits of peers that do not answer, as this owner last saw them. */
  lastSeen?: LastSeenPeerDependencies,
): Promise<ManageThreadDependenciesResponse> {
  if (!localInstanceId) return response;
  const peerDependents = [
    ...response.peerDependents ?? [],
    ...(await collectPeerActiveDependencies(runtime, undefined, lastSeen)).filter(({ dependency }) => dependency.conditions.some((condition) =>
      condition.target?.instanceId === localInstanceId && condition.backend === thread.backend && condition.threadId === thread.threadId)),
  ];
  return peerDependents.length ? { ...response, peerDependents } : response;
}

/**
 * Settle or Archive on this owner ends the `marked_done` waits other machines
 * keep on those threads, through the Mark Done each peer already takes from
 * this owner (recorded there as `peer:<this instance>`). `isSettled` names
 * the ended threads, and `note` may differ per thread to say which ended it. One fresh active
 * listing per connected peer, then one Mark Done per open prerequisite: the
 * work grows with the matching waits, never with the threads settled.
 * `onlyInstanceId` catches up one peer that was offline. Peers are reached
 * concurrently, each request bounded like the listing, so a slow peer holds
 * up only itself. A peer that does not answer or refuses is left as it was.
 */
export async function markPeerWaitsOnSettledThreadsDone(params: {
  runtime: ThreadDependenciesFederationRuntime;
  localInstanceId: string | undefined;
  isSettled: (thread: { backend: string; threadId: string }) => boolean | Promise<boolean>;
  /** The Mark Done note, or one per thread: Settle and Archive say which ended it. */
  note: string | ((thread: { backend: string; threadId: string }) => string | Promise<string>);
  onlyInstanceId?: string;
}): Promise<{ marked: number; failed: number }> {
  const { runtime, localInstanceId, isSettled, note, onlyInstanceId } = params;
  let marked = 0;
  let failed = 0;
  if (!localInstanceId) return { marked, failed };
  const settled = new Map<string, Promise<boolean>>();
  const settledThread = (backend: string, threadId: string) => {
    const key = JSON.stringify([backend, threadId]);
    let answer = settled.get(key);
    if (!answer) {
      answer = Promise.resolve(isSettled({ backend, threadId })).catch(() => false);
      settled.set(key, answer);
    }
    return answer;
  };
  // The windows' shared snapshot can predate a wait registered a moment
  // before Settle. A reconnect asks only the peer that came back: a restart
  // reconnects every peer, and asking all of them each time is peers² listings.
  invalidatePeerActiveDependencies(runtime, onlyInstanceId);
  const byPeer = new Map<string, { owner: FederationRemoteTarget; dependencies: ThreadDependency[] }>();
  for (const { dependency, owner } of await collectPeerActiveDependencies(runtime, onlyInstanceId)) {
    const entry = byPeer.get(owner.instanceId) ?? { owner, dependencies: [] };
    entry.dependencies.push(dependency);
    byPeer.set(owner.instanceId, entry);
  }
  await Promise.all([...byPeer.values()].map(async ({ owner, dependencies }) => {
    for (const dependency of dependencies) {
      if (dependency.status !== "waiting" && dependency.status !== "ready") continue;
      for (const [conditionIndex, condition] of dependency.conditions.entries()) {
        if (condition.when !== "marked_done" || condition.target?.instanceId !== localInstanceId) continue;
        const key = JSON.stringify(condition);
        if (dependency.evidence.some((entry) => entry.state === "satisfied" && JSON.stringify(entry.condition) === key)) continue;
        if (!await settledThread(condition.backend, condition.threadId)) continue;
        try {
          await withinPeerTimeout(manageRemoteThreadDependencies({
            action: "mark_done", backend: dependency.backend, threadId: dependency.threadId,
            dependencyId: dependency.id, conditionIndex,
            note: typeof note === "string" ? note : await note({ backend: condition.backend, threadId: condition.threadId }),
          }, owner, localInstanceId, runtime), "The peer did not take Mark Done in time.");
          marked += 1;
        } catch {
          failed += 1;
        }
      }
    }
  }));
  if (marked > 0) invalidatePeerActiveDependencies(runtime, onlyInstanceId);
  return { marked, failed };
}

/** Whether a connected peer could keep a wait this owner's threads should hear about. */
export function hasPeerNoticeOwners(runtime: ThreadDependenciesFederationRuntime): boolean {
  return runtime.connectedPeerTargets().some((peer) => supportsNotices(runtime, peer.target));
}

function supportsNotices(runtime: ThreadDependenciesFederationRuntime, target: FederationRemoteTarget): boolean {
  return supports(runtime, target) && runtime.remoteTargetSupportsCapability(target, THREAD_DEPENDENCY_NOTICES_FEDERATION_CAPABILITY);
}

/**
 * The waits peers keep on this owner's `thread` that it has not been told
 * about: a waiting `marked_done` condition naming the thread on this
 * instance, not marked done and with no notice recorded.
 */
export function untoldPeerNoticeWaits(
  peerActive: ReadonlyArray<{ dependency: ThreadDependency; owner: FederationRemoteTarget }>,
  thread: { backend: string; threadId: string },
  localInstanceId: string,
): DependencyPrerequisiteNoticeWait[] {
  return peerActive.flatMap(({ dependency, owner }) => {
    if (dependency.status !== "waiting") return [];
    const conditionIndexes = dependency.conditions.flatMap((condition, index) => {
      if (condition.when !== "marked_done" || condition.target?.instanceId !== localInstanceId
        || condition.backend !== thread.backend || condition.threadId !== thread.threadId) return [];
      const key = JSON.stringify(condition);
      const entry = dependency.evidence.find((evidence) => JSON.stringify(evidence.condition) === key);
      return entry?.state === "satisfied" || entry?.notifiedAt !== undefined ? [] : [index];
    });
    return conditionIndexes.length ? [{
      backend: dependency.backend, threadId: dependency.threadId, dependencyId: dependency.id,
      conditionIndexes, instanceId: owner.instanceId,
    }] : [];
  });
}

/**
 * The untold waits connected peers that keep notice records hold on this
 * owner's `thread`, from one fresh listing per such peer.
 */
export async function collectUntoldPeerNoticeWaits(
  runtime: ThreadDependenciesFederationRuntime,
  thread: { backend: string; threadId: string },
  localInstanceId: string | undefined,
): Promise<DependencyPrerequisiteNoticeWait[]> {
  if (!localInstanceId || !hasPeerNoticeOwners(runtime)) return [];
  const peerActive = (await collectPeerActiveDependencies(runtime)).filter(({ owner }) => supportsNotices(runtime, owner));
  return untoldPeerNoticeWaits(peerActive, thread, localInstanceId);
}

/**
 * This owner's threads that one connected peer's waits name and have not
 * told, from a fresh listing of that peer alone: what a reconnect checks.
 */
export async function untoldThreadsNamedByPeer(
  runtime: ThreadDependenciesFederationRuntime,
  instanceId: string,
  localInstanceId: string | undefined,
): Promise<Array<{ backend: string; threadId: string }>> {
  const peer = runtime.connectedPeerTargets().find((entry) => entry.target.instanceId === instanceId);
  if (!localInstanceId || !peer || !supportsNotices(runtime, peer.target)) return [];
  invalidatePeerActiveDependencies(runtime, instanceId);
  const threads = new Map<string, { backend: string; threadId: string }>();
  for (const { dependency } of await collectPeerActiveDependencies(runtime, instanceId)) {
    for (const condition of dependency.conditions) {
      if (condition.when !== "marked_done" || condition.target?.instanceId !== localInstanceId) continue;
      const thread = { backend: condition.backend, threadId: condition.threadId };
      if (untoldPeerNoticeWaits([{ dependency, owner: peer.target }], thread, localInstanceId).length) {
        threads.set(JSON.stringify([thread.backend, thread.threadId]), thread);
      }
    }
  }
  return [...threads.values()];
}

/**
 * A wait this owner registered names threads on connected peers with
 * `marked_done`: ask each owner that keeps notice records to check those
 * threads now. One request per thread, bounded like the listing; a peer that
 * does not answer catches up when the thread's next turn ends.
 */
export async function hintPeerPrerequisiteOwners(
  runtime: ThreadDependenciesFederationRuntime,
  dependency: ThreadDependency,
  localInstanceId: string | undefined,
): Promise<void> {
  const threads = new Map<string, { owner: FederationRemoteTarget; backend: string; threadId: string }>();
  for (const [index, condition] of dependency.conditions.entries()) {
    const instanceId = condition.target?.instanceId;
    if (condition.when !== "marked_done" || !instanceId || instanceId === localInstanceId) continue;
    const entry = dependency.evidence.find((evidence) => JSON.stringify(evidence.condition) === JSON.stringify(dependency.conditions[index]));
    if (entry?.state === "satisfied" || entry?.notifiedAt !== undefined) continue;
    const owner: FederationRemoteTarget = { scope: "remote", instanceId };
    if (!supportsNotices(runtime, owner)) continue;
    threads.set(JSON.stringify([instanceId, condition.backend, condition.threadId]), { owner, backend: condition.backend, threadId: condition.threadId });
  }
  await Promise.all([...threads.values()].map(async ({ owner, backend, threadId }) => {
    await withinPeerTimeout(manageRemoteThreadDependencies({
      action: "check_notices", backend: backend as ManageThreadDependenciesRequest["backend"], threadId,
    }, owner, localInstanceId, runtime), "The peer did not take the notice check in time.").catch(() => undefined);
  }));
}

/**
 * A hold on the operator changed on this owner's wait: each owner that shows
 * requests on its threads reads this owner's waits again. It uses
 * `check_notices`, whose answer such an owner derives from a fresh listing.
 * A peer that does not answer catches up when it next connects.
 */
export async function hintPeerRequestChanges(
  runtime: ThreadDependenciesFederationRuntime,
  changes: ReadonlyArray<{ target: FederationRemoteTarget; thread: { backend: string; threadId: string } }>,
  localInstanceId: string | undefined,
): Promise<void> {
  // One listing covers every thread of a peer, so one hint does too.
  const byPeer = new Map(changes.map((change) => [change.target.instanceId, change]));
  await Promise.all([...byPeer.values()].map(async ({ target, thread }) => {
    if (target.instanceId === localInstanceId || !supportsNotices(runtime, target)
      || !runtime.remoteTargetSupportsCapability(target, THREAD_DEPENDENCY_REQUESTS_FEDERATION_CAPABILITY)) return;
    await withinPeerTimeout(manageRemoteThreadDependencies({
      action: "check_notices", backend: thread.backend as ManageThreadDependenciesRequest["backend"], threadId: thread.threadId,
    }, target, localInstanceId, runtime), "The peer did not take the request hint in time.").catch(() => undefined);
  }));
}

/**
 * Records on each wait's owner that this owner told its thread. A peer that
 * refuses or does not answer keeps no record, and its wait is offered again
 * after the thread's next turn.
 */
export async function recordPeerNotices(
  runtime: ThreadDependenciesFederationRuntime,
  waits: readonly DependencyPrerequisiteNoticeWait[],
  localInstanceId: string,
): Promise<void> {
  await Promise.all(waits.map(async (wait) => {
    if (!wait.instanceId) return;
    const owner: FederationRemoteTarget = { scope: "remote", instanceId: wait.instanceId };
    for (const conditionIndex of wait.conditionIndexes) {
      await withinPeerTimeout(manageRemoteThreadDependencies({
        action: "record_notice", backend: wait.backend as ManageThreadDependenciesRequest["backend"], threadId: wait.threadId,
        dependencyId: wait.dependencyId, conditionIndex,
      }, owner, localInstanceId, runtime), "The peer did not record the notice in time.").catch(() => undefined);
    }
    invalidatePeerActiveDependencies(runtime, wait.instanceId);
  }));
}

/**
 * The peer notices this owner has sent, by the wait's owner, wait and
 * condition. A notice whose `record_notice` the peer refused or never
 * received would otherwise be offered again after the thread's next turn,
 * and each offer is a turn on that thread. Memory only: after a restart the
 * peer's own record decides.
 */
export class SentPeerNotices {
  private readonly keys = new Set<string>();

  constructor(private readonly limit = 4096) {}

  /** The waits, keeping only conditions this owner has not told yet. */
  unsent(waits: readonly DependencyPrerequisiteNoticeWait[]): DependencyPrerequisiteNoticeWait[] {
    return waits.flatMap((wait) => {
      const conditionIndexes = wait.conditionIndexes.filter((index) => !this.keys.has(sentPeerNoticeKey(wait, index)));
      return conditionIndexes.length ? [{ ...wait, conditionIndexes }] : [];
    });
  }

  add(waits: readonly DependencyPrerequisiteNoticeWait[]): void {
    for (const wait of waits) {
      for (const index of wait.conditionIndexes) {
        this.keys.add(sentPeerNoticeKey(wait, index));
        // Oldest first: a wait that old has long been recorded or ended.
        if (this.keys.size > this.limit) this.keys.delete(this.keys.values().next().value!);
      }
    }
  }
}

function sentPeerNoticeKey(wait: DependencyPrerequisiteNoticeWait, conditionIndex: number): string {
  return JSON.stringify([wait.instanceId, wait.backend, wait.threadId, wait.dependencyId, conditionIndex]);
}

/** The peer waits to put in a notice for this owner's `thread`: untold on their owners, and not sent this run. */
export async function peerNoticeWaitsToTell(
  runtime: ThreadDependenciesFederationRuntime,
  sent: SentPeerNotices,
  thread: { backend: string; threadId: string },
  localInstanceId: string | undefined,
): Promise<DependencyPrerequisiteNoticeWait[]> {
  return sent.unsent(await collectUntoldPeerNoticeWaits(runtime, thread, localInstanceId).catch(() => []));
}

/**
 * After the notice: remember the waits as sent, and record the notice on
 * each owner without waiting for it, so a slow peer holds up nothing.
 */
export function notePeerNoticesSent(
  runtime: ThreadDependenciesFederationRuntime,
  sent: SentPeerNotices,
  waits: readonly DependencyPrerequisiteNoticeWait[],
  localInstanceId: string,
): Promise<void> {
  sent.add(waits);
  return recordPeerNotices(runtime, waits, localInstanceId).catch(() => undefined);
}

/**
 * This owner's threads that a connected peer's untold `marked_done` wait may
 * name: from that peer's registration hint, or from a reconnect's listing. A
 * turn end looks up peers only for these, so unrelated turns cost no peer
 * listing. A thread leaves once a lookup finds nothing left to tell it.
 * Memory only: every peer reconnects after a restart, and its catch-up
 * fills this again.
 */
export class PeerNamedThreads {
  private readonly keys = new Set<string>();

  constructor(private readonly limit = 4096) {}

  note(thread: { backend: string; threadId: string }): void {
    this.keys.delete(namedThreadKey(thread));
    this.keys.add(namedThreadKey(thread));
    if (this.keys.size > this.limit) this.keys.delete(this.keys.values().next().value!);
  }

  has(thread: { backend: string; threadId: string }): boolean {
    return this.keys.has(namedThreadKey(thread));
  }

  forget(thread: { backend: string; threadId: string }): void {
    this.keys.delete(namedThreadKey(thread));
  }
}

function namedThreadKey(thread: { backend: string; threadId: string }): string {
  return JSON.stringify([thread.backend, thread.threadId]);
}

export function stripContinuationField(item: ThreadDependency): ThreadDependency {
  if (item.continuation === undefined) return item;
  const { continuation: _continuation, ...rest } = item;
  return rest;
}

function isActiveDependencyRow(item: ThreadDependency): boolean {
  return item.status === "waiting" || item.status === "ready" || item.status === "dispatching";
}

function canonicalCiRunUrl(url: string): string {
  return url.replace(/\/attempts\/\d+\/?$/, "").replace(/\/+$/, "");
}

function normalizedCiRunKey(ciRun: NonNullable<ThreadDependencyCondition["ciRun"]>): string {
  return JSON.stringify({
    url: canonicalCiRunUrl(ciRun.url),
    on: threadDependencyCiRunOutcomes(ciRun),
    environments: [...new Set((ciRun.environments ?? []).map((name) => name.trim().toLowerCase()))].sort(),
  });
}

function conditionMatchesCreateRequest(actual: ThreadDependencyCondition, requested: ThreadDependencyCondition): boolean {
  if (actual.when !== requested.when || actual.backend !== requested.backend || actual.threadId !== requested.threadId) {
    return false;
  }
  if (requested.turnId !== undefined && actual.turnId !== requested.turnId) return false;
  if (requested.prUrl !== undefined && actual.prUrl !== requested.prUrl) return false;
  if (requested.headSha !== undefined && actual.headSha !== requested.headSha) return false;
  if (requested.subject !== undefined && actual.subject !== requested.subject) return false;
  if ((actual.target?.instanceId ?? "") !== (requested.target?.instanceId ?? "")) return false;
  if (requested.ciRun) {
    if (!actual.ciRun || normalizedCiRunKey(actual.ciRun) !== normalizedCiRunKey(requested.ciRun)) return false;
  }
  if (requested.localFile) {
    if (!actual.localFile || actual.localFile.path !== requested.localFile.path) return false;
  }
  if (requested.resourceCheckout) {
    if (!actual.resourceCheckout
      || actual.resourceCheckout.resourceId !== requested.resourceCheckout.resourceId
      || actual.resourceCheckout.requestKey !== requested.resourceCheckout.requestKey) return false;
  }
  return true;
}

function conditionsMatchCreateRequest(
  actual: readonly ThreadDependencyCondition[],
  requested: readonly ThreadDependencyCondition[],
): boolean {
  if (actual.length !== requested.length) return false;
  const used = new Array<boolean>(actual.length).fill(false);
  const search = (reqIndex: number): boolean => {
    if (reqIndex === requested.length) return true;
    const reqCondition = requested[reqIndex]!;
    for (let i = 0; i < actual.length; i++) {
      if (used[i] || !conditionMatchesCreateRequest(actual[i]!, reqCondition)) continue;
      used[i] = true;
      if (search(reqIndex + 1)) return true;
      used[i] = false;
    }
    return false;
  };
  return search(0);
}

function matchesCreateRequest(candidate: ThreadDependency, request: ManageThreadDependenciesRequest): boolean {
  if (!request.conditions?.length) return false;
  if (!conditionsMatchCreateRequest(candidate.conditions, request.conditions)) return false;
  if (candidate.backend !== request.backend || candidate.threadId !== request.threadId) return false;
  if ((candidate.deliver ?? "agent") !== (request.deliver ?? "agent")) return false;
  if (candidate.onFailure !== (request.onFailure ?? "notify")) return false;
  if ((candidate.holdMerge ?? false) !== (request.holdMerge ?? false)) return false;
  if ((candidate.wakeOn ?? "") !== (request.wakeOn ?? "")) return false;
  if (candidate.coalesceWindowMs !== request.coalesceWindowMs) return false;
  if ((candidate.repeat ?? false) !== (request.repeat ?? false)) return false;
  if ((candidate.handoff ?? false) !== (request.handoff ?? false)) return false;
  if (candidate.conditions.length > 1 && candidate.mode !== (request.mode ?? "all")) return false;
  const requestedSteps = request.steps ? request.steps.map((step) => step.trim()) : [];
  if (JSON.stringify(candidate.steps ?? []) !== JSON.stringify(requestedSteps)) return false;
  return true;
}

function pickNewestDependency(items: readonly ThreadDependency[]): ThreadDependency | undefined {
  return items.reduce<ThreadDependency | undefined>((best, candidate) => {
    if (!best) return candidate;
    if (candidate.updatedAt !== best.updatedAt) return candidate.updatedAt > best.updatedAt ? candidate : best;
    return candidate.createdAt > best.createdAt ? candidate : best;
  }, undefined);
}

function matchOlderPeerCreate(
  dependencies: readonly ThreadDependency[],
  request: ManageThreadDependenciesRequest,
): ThreadDependency | undefined {
  const nonCancelled = dependencies.filter((item) => item.status !== "cancelled" && item.status !== "dismissed");
  const pool = nonCancelled.length > 0 ? nonCancelled : dependencies;
  const conditionMatches = request.conditions?.length
    ? pool.filter((item) => matchesCreateRequest(item, request))
    : [];
  const candidates = conditionMatches.length > 0 ? conditionMatches : pool;
  const expectedContinuation = request.continuation?.trim();
  const continuationMatches = expectedContinuation !== undefined
    ? candidates.filter((item) => (item.continuation ?? "").trim() === expectedContinuation)
    : [];
  const narrowed = continuationMatches.length > 0 ? continuationMatches : candidates;
  const active = narrowed.filter(isActiveDependencyRow);
  return pickNewestDependency(active.length > 0 ? active : narrowed);
}

/**
 * Defensively bounds a remote peer's dependency reply for agent calls, in case
 * the peer runs an older version that ignored `brief`, `includeHistory`, or `limit`.
 */
export function compactAgentDependencyResponse(
  response: ManageThreadDependenciesResponse,
  request: ManageThreadDependenciesRequest,
): ManageThreadDependenciesResponse {
  if (request.action === "list") {
    const includeHistory = request.includeHistory === true;
    const brief = request.brief === true;
    const all = response.dependencies;
    let selected: ThreadDependency[];
    if (!includeHistory) {
      selected = all.filter(isActiveDependencyRow);
      if (request.limit !== undefined) selected = selected.slice(0, request.limit);
    } else if (request.limit !== undefined) {
      selected = all.slice(0, request.limit);
    } else {
      const active = all.filter(isActiveDependencyRow);
      const history = all.filter((item) => !isActiveDependencyRow(item)).slice(0, 20);
      selected = [...active, ...history];
    }
    const dependencies = selected.map((item) =>
      brief || !isActiveDependencyRow(item) ? stripContinuationField(item) : item);
    return {
      ...response,
      dependencies,
      ...(response.dependents ? { dependents: response.dependents.map(stripContinuationField) } : {}),
      ...(response.peerDependents ? {
        peerDependents: response.peerDependents.map((entry) => ({
          ...entry,
          dependency: stripContinuationField(entry.dependency),
        })),
      } : {}),
    };
  }
  if (request.action === "create" || request.action === "cancel" || request.action === "dismiss" || request.action === "mark_done"
    || request.action === "hold") {
    let matched: ThreadDependency | undefined;
    if (request.dependencyId) {
      matched = response.dependencies.find((item) => item.id === request.dependencyId);
    } else if (response.dependencies.length <= 1) {
      matched = response.dependencies[0];
    } else if (request.action === "create") {
      matched = matchOlderPeerCreate(response.dependencies, request);
    } else {
      matched = pickNewestDependency(response.dependencies);
    }
    return {
      dependencies: matched ? [stripContinuationField(matched)] : [],
      ...(response.recoveryProtection && matched?.conditions[0]?.when === "compaction_completed"
        ? { recoveryProtection: response.recoveryProtection } : {}),
    };
  }
  return response;
}

