import type {
  AppServerBackendKind,
  AppServerThreadMessageOrigin,
} from "@pwragent/shared/contracts/normalized-app-server";
import {
  normalizeMaxConcurrentTurns,
  normalizeProviderAutomationPolicies,
  type DesktopProviderConcurrencyStatus,
  type ProviderAutomationPolicyTable,
  type ProviderConcurrencyWaitState,
} from "@pwragent/shared/provider-automation-policy";

export type ProviderConcurrencyTier = "interactive" | "background";

export type ProviderSlotReleaseReason =
  | "completed"
  | "failed"
  | "cancelled"
  | "archived"
  | "deleted";

export type ProviderConcurrencyWaitEntry = {
  readonly id: string;
  readonly provider: AppServerBackendKind;
  readonly threadKey: string;
  readonly tier: ProviderConcurrencyTier;
  readonly enqueuedSeq: number;
};

export type ProviderConcurrencyState = {
  readonly caps: ReadonlyMap<AppServerBackendKind, number>;
  readonly inFlightByProvider: ReadonlyMap<AppServerBackendKind, ReadonlySet<string>>;
  readonly waitQueueByProvider: ReadonlyMap<
    AppServerBackendKind,
    readonly ProviderConcurrencyWaitEntry[]
  >;
  readonly nextSeq: number;
};

export type ProviderConcurrencyAction =
  | {
      type: "set_cap";
      provider: AppServerBackendKind;
      cap: number | null | undefined;
    }
  | {
      type: "sync_caps";
      policies: ProviderAutomationPolicyTable | undefined;
    }
  | {
      type: "mark_in_flight";
      provider: AppServerBackendKind;
      threadKey: string;
      replaceThreadKey?: string;
    }
  | {
      type: "request_slot";
      id: string;
      provider: AppServerBackendKind;
      threadKey: string;
      tier: ProviderConcurrencyTier;
      override?: boolean;
    }
  | {
      type: "start_now";
      id: string;
    }
  | {
      type: "replace_wait";
      id: string;
      replacementId: string;
    }
  | {
      type: "cancel_wait";
      id: string;
    }
  | {
      type: "cancel_thread_waits";
      provider: AppServerBackendKind;
      threadKey: string;
    }
  | {
      type: "release_slot";
      provider: AppServerBackendKind;
      threadKey: string;
      reason: ProviderSlotReleaseReason;
    };

export type ProviderConcurrencyTransitionResult = {
  readonly state: ProviderConcurrencyState;
  readonly decision?: "admitted" | "held" | "not_found";
  /** True when this transition newly added `threadKey` to `inFlightByProvider`. */
  readonly acquired?: boolean;
  readonly admitted: readonly ProviderConcurrencyWaitEntry[];
  readonly waitState?: ProviderConcurrencyWaitState;
  readonly changedProviders: readonly AppServerBackendKind[];
};

export function createInitialProviderConcurrencyState(
  policies?: ProviderAutomationPolicyTable,
): ProviderConcurrencyState {
  const base: ProviderConcurrencyState = {
    caps: new Map(),
    inFlightByProvider: new Map(),
    waitQueueByProvider: new Map(),
    nextSeq: 1,
  };
  if (!policies) return base;
  return transitionProviderConcurrencyState(base, {
    type: "sync_caps",
    policies,
  }).state;
}

export function classifyTurnConcurrencyTier(params: {
  origin?: string;
  messageOrigin?: AppServerThreadMessageOrigin;
}): ProviderConcurrencyTier {
  const origin = params.origin ?? "manual";
  const messageOrigin = params.messageOrigin;
  if (messageOrigin) {
    if (messageOrigin.operatorApproved === true) {
      return "interactive";
    }
    if (
      messageOrigin.kind === "agent"
      || messageOrigin.kind === "sub-agent"
      || messageOrigin.kind === "pwragent"
    ) {
      return "background";
    }
    if (messageOrigin.kind === "messaging") {
      return "interactive";
    }
  }
  if (origin === "manual" || origin === "messaging") {
    return "interactive";
  }
  return "background";
}

function tierRank(tier: ProviderConcurrencyTier): number {
  return tier === "interactive" ? 0 : 1;
}

function insertOrderedWaitEntry(
  queue: readonly ProviderConcurrencyWaitEntry[],
  entry: ProviderConcurrencyWaitEntry,
): readonly ProviderConcurrencyWaitEntry[] {
  const next = queue.slice();
  const rank = tierRank(entry.tier);
  let insertAt = next.length;
  for (let index = 0; index < next.length; index++) {
    const candidate = next[index]!;
    const candidateRank = tierRank(candidate.tier);
    if (
      rank < candidateRank
      || (rank === candidateRank && entry.enqueuedSeq < candidate.enqueuedSeq)
    ) {
      insertAt = index;
      break;
    }
  }
  next.splice(insertAt, 0, entry);
  return next;
}

function setInFlightSet(
  map: ReadonlyMap<AppServerBackendKind, ReadonlySet<string>>,
  provider: AppServerBackendKind,
  nextSet: ReadonlySet<string>,
): ReadonlyMap<AppServerBackendKind, ReadonlySet<string>> {
  const next = new Map(map);
  if (nextSet.size === 0) {
    next.delete(provider);
  } else {
    next.set(provider, nextSet);
  }
  return next;
}

function setWaitQueue(
  map: ReadonlyMap<AppServerBackendKind, readonly ProviderConcurrencyWaitEntry[]>,
  provider: AppServerBackendKind,
  nextQueue: readonly ProviderConcurrencyWaitEntry[],
): ReadonlyMap<AppServerBackendKind, readonly ProviderConcurrencyWaitEntry[]> {
  const next = new Map(map);
  if (nextQueue.length === 0) {
    next.delete(provider);
  } else {
    next.set(provider, nextQueue);
  }
  return next;
}

function drainProviderQueue(
  state: ProviderConcurrencyState,
  provider: AppServerBackendKind,
): {
  state: ProviderConcurrencyState;
  admitted: readonly ProviderConcurrencyWaitEntry[];
} {
  const queue = state.waitQueueByProvider.get(provider);
  if (!queue || queue.length === 0) {
    return { state, admitted: [] };
  }
  const cap = state.caps.get(provider);
  const currentInFlight = state.inFlightByProvider.get(provider) ?? new Set<string>();
  const nextInFlight = new Set(currentInFlight);
  const admitted: ProviderConcurrencyWaitEntry[] = [];
  const remaining: ProviderConcurrencyWaitEntry[] = [];

  for (const entry of queue) {
    const hasCapacity = cap === undefined || nextInFlight.size < cap;
    if (hasCapacity && !nextInFlight.has(entry.threadKey)) {
      nextInFlight.add(entry.threadKey);
      admitted.push(entry);
    } else {
      remaining.push(entry);
    }
  }

  if (admitted.length === 0) {
    return { state, admitted };
  }

  return {
    state: {
      ...state,
      inFlightByProvider: setInFlightSet(
        state.inFlightByProvider,
        provider,
        nextInFlight,
      ),
      waitQueueByProvider: setWaitQueue(
        state.waitQueueByProvider,
        provider,
        remaining,
      ),
    },
    admitted,
  };
}

function buildWaitState(
  state: ProviderConcurrencyState,
  entry: ProviderConcurrencyWaitEntry,
  position: number,
): ProviderConcurrencyWaitState {
  const inFlightCount = state.inFlightByProvider.get(entry.provider)?.size ?? 0;
  const effectiveCap = state.caps.get(entry.provider) ?? 0;
  return {
    provider: entry.provider,
    inFlightCount,
    effectiveCap,
    position,
    tier: entry.tier,
    canStartNow: entry.tier === "interactive",
  };
}

export function getProviderConcurrencyStatus(
  state: ProviderConcurrencyState,
  provider: AppServerBackendKind,
): DesktopProviderConcurrencyStatus {
  const cap = state.caps.get(provider);
  return {
    inFlightCount: state.inFlightByProvider.get(provider)?.size ?? 0,
    queuedCount: state.waitQueueByProvider.get(provider)?.length ?? 0,
    effectiveCap: cap ?? null,
  };
}

// Queue reads project every waiting turn. Index each immutable set of wait
// queues once, but read caps and in-flight counts from the current state.
const waitIndexes = new WeakMap<
  ProviderConcurrencyState["waitQueueByProvider"],
  Map<string, { entry: ProviderConcurrencyWaitEntry; position: number }>
>();

export function getWaitStateForEntry(
  state: ProviderConcurrencyState,
  id: string,
): ProviderConcurrencyWaitState | undefined {
  if (!state.waitQueueByProvider.size) return undefined;
  let index = waitIndexes.get(state.waitQueueByProvider);
  if (!index) {
    index = new Map();
    for (const queue of state.waitQueueByProvider.values()) {
      for (const [i, entry] of queue.entries()) index.set(entry.id, { entry, position: i + 1 });
    }
    waitIndexes.set(state.waitQueueByProvider, index);
  }
  const wait = index.get(id);
  return wait && buildWaitState(state, wait.entry, wait.position);
}

export function getWaitStateForThread(
  state: ProviderConcurrencyState,
  provider: AppServerBackendKind,
  threadKey: string,
): ProviderConcurrencyWaitState | undefined {
  const queue = state.waitQueueByProvider.get(provider);
  if (!queue) return undefined;
  const index = queue.findIndex((entry) => entry.threadKey === threadKey);
  if (index === -1) return undefined;
  return buildWaitState(state, queue[index]!, index + 1);
}

/**
 * Pure state-machine reducer for per-provider in-flight turn concurrency caps
 * and priority/FIFO burst holding.
 */
export function transitionProviderConcurrencyState(
  state: ProviderConcurrencyState,
  action: ProviderConcurrencyAction,
): ProviderConcurrencyTransitionResult {
  switch (action.type) {
    case "set_cap": {
      const normalized = normalizeMaxConcurrentTurns(action.cap);
      const previous = state.caps.get(action.provider);
      if (previous === normalized) {
        return { state, admitted: [], changedProviders: [] };
      }
      const nextCaps = new Map(state.caps);
      if (normalized === undefined) {
        nextCaps.delete(action.provider);
      } else {
        nextCaps.set(action.provider, normalized);
      }
      const updated: ProviderConcurrencyState = {
        ...state,
        caps: nextCaps,
      };
      const drained = drainProviderQueue(updated, action.provider);
      return {
        state: drained.state,
        admitted: drained.admitted,
        changedProviders: [action.provider],
      };
    }

    case "sync_caps": {
      const normalizedPolicies = normalizeProviderAutomationPolicies(action.policies);
      const nextCaps = new Map<AppServerBackendKind, number>();
      for (const entry of Object.values(normalizedPolicies)) {
        const cap = normalizeMaxConcurrentTurns(entry.maxConcurrentTurns);
        if (cap !== undefined) {
          nextCaps.set(entry.provider, cap);
        }
      }
      const allProviders = new Set<AppServerBackendKind>([
        ...state.caps.keys(),
        ...nextCaps.keys(),
      ]);
      const changedProviders: AppServerBackendKind[] = [];
      for (const provider of allProviders) {
        if (state.caps.get(provider) !== nextCaps.get(provider)) {
          changedProviders.push(provider);
        }
      }
      if (changedProviders.length === 0) {
        return { state, admitted: [], changedProviders: [] };
      }
      let nextState: ProviderConcurrencyState = {
        ...state,
        caps: nextCaps,
      };
      const admitted: ProviderConcurrencyWaitEntry[] = [];
      for (const provider of changedProviders) {
        const drained = drainProviderQueue(nextState, provider);
        nextState = drained.state;
        admitted.push(...drained.admitted);
      }
      return {
        state: nextState,
        admitted,
        changedProviders,
      };
    }

    case "mark_in_flight": {
      const current = state.inFlightByProvider.get(action.provider);
      // Bind a provisional worker slot atomically. A release followed by
      // reacquisition could admit another waiter in the middle.
      if (action.replaceThreadKey !== undefined) {
        if (!current?.has(action.replaceThreadKey) || current.has(action.threadKey)) {
          throw Error("Provider reservation cannot be transferred.");
        }
      } else if (current?.has(action.threadKey)) {
        return { state, admitted: [], changedProviders: [] };
      }
      const nextSet = new Set(current);
      if (action.replaceThreadKey !== undefined) nextSet.delete(action.replaceThreadKey);
      nextSet.add(action.threadKey);
      return {
        state: {
          ...state,
          inFlightByProvider: setInFlightSet(
            state.inFlightByProvider,
            action.provider,
            nextSet,
          ),
        },
        admitted: [],
        changedProviders: [action.provider],
      };
    }

    case "request_slot": {
      const currentInFlight = state.inFlightByProvider.get(action.provider);
      // Already-running threads hold an active slot: never block steers or
      // follow-up sends to an already-in-flight thread.
      if (currentInFlight?.has(action.threadKey)) {
        return {
          state,
          decision: "admitted",
          acquired: false,
          admitted: [],
          changedProviders: [],
        };
      }

      const cap = state.caps.get(action.provider);
      const currentQueue = state.waitQueueByProvider.get(action.provider) ?? [];
      const existingIndex = currentQueue.findIndex((entry) => entry.id === action.id);
      const inFlightCount = currentInFlight?.size ?? 0;
      const hasEligibleWaiterAhead = currentQueue.some(
        (entry, idx) =>
          (existingIndex === -1 || idx < existingIndex)
          && !currentInFlight?.has(entry.threadKey),
      );

      const canAdmitNow =
        action.override === true
        || cap === undefined
        || (inFlightCount < cap && !hasEligibleWaiterAhead);

      if (canAdmitNow) {
        const nextSet = new Set(currentInFlight);
        nextSet.add(action.threadKey);
        const nextQueue =
          existingIndex === -1
            ? currentQueue
            : currentQueue.filter((entry) => entry.id !== action.id);
        return {
          state: {
            ...state,
            inFlightByProvider: setInFlightSet(
              state.inFlightByProvider,
              action.provider,
              nextSet,
            ),
            waitQueueByProvider: setWaitQueue(
              state.waitQueueByProvider,
              action.provider,
              nextQueue,
            ),
          },
          decision: "admitted",
          acquired: true,
          admitted: [],
          changedProviders: [action.provider],
        };
      }

      if (existingIndex !== -1) {
        const existing = currentQueue[existingIndex]!;
        return {
          state,
          decision: "held",
          acquired: false,
          admitted: [],
          waitState: buildWaitState(state, existing, existingIndex + 1),
          changedProviders: [],
        };
      }

      const entry: ProviderConcurrencyWaitEntry = {
        id: action.id,
        provider: action.provider,
        threadKey: action.threadKey,
        tier: action.tier,
        enqueuedSeq: state.nextSeq,
      };
      const nextQueue = insertOrderedWaitEntry(currentQueue, entry);
      const nextState: ProviderConcurrencyState = {
        ...state,
        waitQueueByProvider: setWaitQueue(
          state.waitQueueByProvider,
          action.provider,
          nextQueue,
        ),
        nextSeq: state.nextSeq + 1,
      };
      const position = nextQueue.findIndex((candidate) => candidate.id === entry.id) + 1;
      return {
        state: nextState,
        decision: "held",
        acquired: false,
        admitted: [],
        waitState: buildWaitState(nextState, entry, position),
        changedProviders: [action.provider],
      };
    }

    case "start_now": {
      for (const [provider, queue] of state.waitQueueByProvider.entries()) {
        const index = queue.findIndex((entry) => entry.id === action.id);
        if (index === -1) continue;
        const entry = queue[index]!;
        const nextQueue = queue.filter((candidate) => candidate.id !== action.id);
        const nextSet = new Set(state.inFlightByProvider.get(provider));
        nextSet.add(entry.threadKey);
        const nextState: ProviderConcurrencyState = {
          ...state,
          inFlightByProvider: setInFlightSet(
            state.inFlightByProvider,
            provider,
            nextSet,
          ),
          waitQueueByProvider: setWaitQueue(
            state.waitQueueByProvider,
            provider,
            nextQueue,
          ),
        };
        return {
          state: nextState,
          decision: "admitted",
          admitted: [entry],
          changedProviders: [provider],
        };
      }
      return {
        state,
        decision: "not_found",
        admitted: [],
        changedProviders: [],
      };
    }

    case "replace_wait":
    case "cancel_wait": {
      for (const [provider, queue] of state.waitQueueByProvider.entries()) {
        const index = queue.findIndex(entry => entry.id === action.id);
        if (index < 0) continue;
        // A replacement keeps the original sender, tier and FIFO position.
        const nextQueue = queue.slice();
        if (action.type === "replace_wait") {
          nextQueue[index] = { ...queue[index]!, id: action.replacementId };
        } else {
          nextQueue.splice(index, 1);
        }
        const nextState: ProviderConcurrencyState = {
          ...state,
          waitQueueByProvider: setWaitQueue(
            state.waitQueueByProvider,
            provider,
            nextQueue,
          ),
        };
        return {
          state: nextState,
          admitted: [],
          changedProviders: [provider],
        };
      }
      return { state, admitted: [], changedProviders: [] };
    }

    case "cancel_thread_waits": {
      const queue = state.waitQueueByProvider.get(action.provider);
      if (!queue || !queue.some((entry) => entry.threadKey === action.threadKey)) {
        return { state, admitted: [], changedProviders: [] };
      }
      const nextQueue = queue.filter((entry) => entry.threadKey !== action.threadKey);
      return {
        state: {
          ...state,
          waitQueueByProvider: setWaitQueue(
            state.waitQueueByProvider,
            action.provider,
            nextQueue,
          ),
        },
        admitted: [],
        changedProviders: [action.provider],
      };
    }

    case "release_slot": {
      const currentSet = state.inFlightByProvider.get(action.provider);
      const hadSlot = currentSet?.has(action.threadKey) ?? false;
      const shouldPurgeWaits =
        action.reason === "archived" || action.reason === "deleted";
      const currentQueue = state.waitQueueByProvider.get(action.provider);
      const hadWaits =
        shouldPurgeWaits
        && Boolean(currentQueue?.some((entry) => entry.threadKey === action.threadKey));

      if (!hadSlot && !hadWaits) {
        return { state, admitted: [], changedProviders: [] };
      }

      const nextSet = new Set(currentSet);
      nextSet.delete(action.threadKey);
      const nextQueue = hadWaits
        ? currentQueue!.filter((entry) => entry.threadKey !== action.threadKey)
        : (currentQueue ?? []);

      const released: ProviderConcurrencyState = {
        ...state,
        inFlightByProvider: setInFlightSet(
          state.inFlightByProvider,
          action.provider,
          nextSet,
        ),
        waitQueueByProvider: setWaitQueue(
          state.waitQueueByProvider,
          action.provider,
          nextQueue,
        ),
      };
      const drained = drainProviderQueue(released, action.provider);
      return {
        state: drained.state,
        admitted: drained.admitted,
        changedProviders: [action.provider],
      };
    }
  }
}

export type ProviderConcurrencySchedulerOptions = {
  initialPolicies?: ProviderAutomationPolicyTable;
  onAdmitted?: (entries: readonly ProviderConcurrencyWaitEntry[]) => void;
  onStateChanged?: (providers: readonly AppServerBackendKind[]) => void;
};

/**
 * Host-independent stateful wrapper around {@link transitionProviderConcurrencyState}.
 * Keeps all slot accounting strictly in memory (zero SQLite commits).
 */
export class ProviderConcurrencyScheduler {
  private state: ProviderConcurrencyState;
  private readonly onAdmitted?: (
    entries: readonly ProviderConcurrencyWaitEntry[],
  ) => void;
  private readonly onStateChanged?: (
    providers: readonly AppServerBackendKind[],
  ) => void;

  constructor(options: ProviderConcurrencySchedulerOptions = {}) {
    this.state = createInitialProviderConcurrencyState(options.initialPolicies);
    this.onAdmitted = options.onAdmitted;
    this.onStateChanged = options.onStateChanged;
  }

  getState(): ProviderConcurrencyState {
    return this.state;
  }

  private dispatch(
    action: ProviderConcurrencyAction,
  ): ProviderConcurrencyTransitionResult {
    const result = transitionProviderConcurrencyState(this.state, action);
    this.state = result.state;
    if (result.admitted.length > 0) {
      this.onAdmitted?.(result.admitted);
    }
    if (result.changedProviders.length > 0) {
      this.onStateChanged?.(result.changedProviders);
    }
    return result;
  }

  setCap(
    provider: AppServerBackendKind,
    cap: number | null | undefined,
  ): readonly ProviderConcurrencyWaitEntry[] {
    return this.dispatch({ type: "set_cap", provider, cap }).admitted;
  }

  syncCaps(
    policies: ProviderAutomationPolicyTable | undefined,
  ): readonly ProviderConcurrencyWaitEntry[] {
    return this.dispatch({ type: "sync_caps", policies }).admitted;
  }

  markInFlight(provider: AppServerBackendKind, threadKey: string, replaceThreadKey?: string): void {
    this.dispatch({ type: "mark_in_flight", provider, threadKey, replaceThreadKey });
  }

  requestSlot(params: {
    id: string;
    provider: AppServerBackendKind;
    threadKey: string;
    tier: ProviderConcurrencyTier;
    override?: boolean;
  }): {
    decision: "admitted" | "held";
    acquired: boolean;
    waitState?: ProviderConcurrencyWaitState;
  } {
    const result = this.dispatch({ type: "request_slot", ...params });
    return {
      decision: result.decision === "held" ? "held" : "admitted",
      acquired: result.acquired === true,
      ...(result.waitState ? { waitState: result.waitState } : {}),
    };
  }

  startNow(id: string): ProviderConcurrencyWaitEntry | undefined {
    const result = this.dispatch({ type: "start_now", id });
    return result.admitted[0];
  }

  replaceWait(id: string, replacementId: string): void {
    this.dispatch({ type: "replace_wait", id, replacementId });
  }

  cancelWait(id: string): void {
    this.dispatch({ type: "cancel_wait", id });
  }

  cancelThreadWaits(provider: AppServerBackendKind, threadKey: string): void {
    this.dispatch({ type: "cancel_thread_waits", provider, threadKey });
  }

  releaseSlot(
    provider: AppServerBackendKind,
    threadKey: string,
    reason: ProviderSlotReleaseReason,
  ): readonly ProviderConcurrencyWaitEntry[] {
    return this.dispatch({
      type: "release_slot",
      provider,
      threadKey,
      reason,
    }).admitted;
  }

  statusForProvider(
    provider: AppServerBackendKind,
  ): DesktopProviderConcurrencyStatus {
    return getProviderConcurrencyStatus(this.state, provider);
  }

  waitStateForEntry(id: string): ProviderConcurrencyWaitState | undefined {
    return getWaitStateForEntry(this.state, id);
  }

  waitStateForThread(
    provider: AppServerBackendKind,
    threadKey: string,
  ): ProviderConcurrencyWaitState | undefined {
    return getWaitStateForThread(this.state, provider, threadKey);
  }

  isThreadInFlight(provider: AppServerBackendKind, threadKey: string): boolean {
    return this.state.inFlightByProvider.get(provider)?.has(threadKey) ?? false;
  }

  listWaitingForProvider(
    provider: AppServerBackendKind,
  ): readonly ProviderConcurrencyWaitEntry[] {
    return this.state.waitQueueByProvider.get(provider) ?? [];
  }
}
