import { federationTargetsEqual } from "../../lib/federated-thread-events";
import { notificationIncludesDraftContent } from "./queued-message-content";
import type { FederationTarget } from "@pwragent/shared/contracts/federation";
import type { NavigationThreadSummary } from "@pwragent/shared/contracts/navigation";
import type { ScheduledThreadAction } from "@pwragent/shared/contracts/scheduled-thread-actions";
import type { DesktopApi } from "../../lib/desktop-api";
import { readRendererFederationTarget } from "../../lib/federation-window";
import {
  buildThreadComposerScopeKey,
  type ComposerDraftStore,
  type ComposerQueuedTurnSnapshot,
} from "./useComposerDraftStore";

type ComposerDestination = { scopeKey: string; submitting?: boolean };
const handoffTargets = new WeakMap<ComposerDraftStore, Map<string, ComposerDestination>>();
const draftHandoffListeners = new WeakMap<ComposerDraftStore, Set<(scopeKey: string) => void>>();
const composerHandoffListeners = new WeakMap<ComposerDraftStore, Set<(source: string, target: string) => void>>();

/** Capture transient editor state before navigation replaces the launchpad. */
export function subscribeLaunchpadComposerHandoffs(
  store: ComposerDraftStore,
  listener: (source: string, target: string) => void,
): () => void {
  let listeners = composerHandoffListeners.get(store);
  if (!listeners) {
    listeners = new Set();
    composerHandoffListeners.set(store, listeners);
  }
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function subscribeLaunchpadDraftHandoffs(
  store: ComposerDraftStore,
  listener: (scopeKey: string) => void,
): () => void {
  let listeners = draftHandoffListeners.get(store);
  if (!listeners) {
    listeners = new Set();
    draftHandoffListeners.set(store, listeners);
  }
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function notifyLaunchpadDraftHandoff(store: ComposerDraftStore, scopeKey: string): void {
  for (const listener of draftHandoffListeners.get(store) ?? []) listener(scopeKey);
}

type ScheduledFirstActionEvidence = Pick<
  ScheduledThreadAction, "status" | "turnId" | "errorMessage" | "updatedAt"
>;
type ScheduledFirstActionState = {
  observed: Map<string, ScheduledFirstActionEvidence>;
  waiting: Map<string, (action: ScheduledFirstActionEvidence) => void>;
};
const scheduledFirstActions = new WeakMap<ComposerDraftStore, ScheduledFirstActionState>();

function scheduledFirstActionState(store: ComposerDraftStore): ScheduledFirstActionState {
  let state = scheduledFirstActions.get(store);
  if (!state) {
    state = { observed: new Map(), waiting: new Map() };
    scheduledFirstActions.set(store, state);
  }
  return state;
}

/** Retain positive admission evidence even if it arrives before materialization returns. */
export function observeLaunchpadScheduledAction(store: ComposerDraftStore, action: ScheduledThreadAction, target: FederationTarget = { scope: "local" }): void {
  if (!["started", "failed", "cancelled", "held"].includes(action.status)) return;
  const state = scheduledFirstActionState(store);
  const key = `${buildThreadComposerScopeKey(action.backend, action.threadId, target)}:${action.id}`;
  const previous = state.observed.get(key);
  if (previous && previous.updatedAt > action.updatedAt) return;
  state.observed.set(key, {
    status: action.status,
    turnId: action.turnId,
    errorMessage: action.errorMessage,
    updatedAt: action.updatedAt,
  });
  state.waiting.get(key)?.(action);
}

export function getLaunchpadComposerDestination(
  store: ComposerDraftStore,
  scopeKey: string,
): ComposerDestination {
  let targets = handoffTargets.get(store);
  if (!targets) {
    targets = new Map();
    handoffTargets.set(store, targets);
  }
  let destination = targets.get(scopeKey);
  if (!destination) {
    destination = { scopeKey };
    targets.set(scopeKey, destination);
  }
  return destination;
}

export function beginLaunchpadComposition(store: ComposerDraftStore, scopeKey: string): void {
  handoffTargets.get(store)?.delete(scopeKey);
  getLaunchpadComposerDestination(store, scopeKey);
}

export function resolveLaunchpadComposerScope(store: ComposerDraftStore, scopeKey: string): string {
  return handoffTargets.get(store)?.get(scopeKey)?.scopeKey ?? scopeKey;
}

function moveLaunchpadQueue(
  store: ComposerDraftStore,
  from: string,
  to: string,
  phase: "start" | "rollback",
): void {
  const queued = store.getQueuedTurns(from);
  if (queued.length === 0) return;
  // A retry may use a different prompt. Require Resume before delivery.
  const moved = phase === "rollback" ? queued.map((turn) => ({ ...turn, paused: true })) : queued;
  store.setQueuedTurns(to, [...store.getQueuedTurns(to), ...moved]);
  store.deleteQueuedTurn(from);
}

/** Claim the cleared editor before navigation can render or the owner can reply. */
export function startLaunchpadComposer(
  store: ComposerDraftStore,
  editable: string,
  starting: string,
): (() => void) | undefined {
  const destination = getLaunchpadComposerDestination(store, editable);
  if (!destination.submitting) return;
  destination.submitting = false;
  destination.scopeKey = starting;
  // Attachment preparation that began after Send follows both handoffs.
  handoffTargets.get(store)!.set(starting, destination);
  const followUp = store.get(editable);
  if (followUp) {
    store.set(starting, followUp);
    store.delete(editable);
  }
  moveLaunchpadQueue(store, editable, starting, "start");
  const parked = store.popDraft(editable);
  if (parked) store.set(editable, parked);
  const restored = store.get(editable);

  // No thread was created. Keep a newer launchpad visit intact and return
  // unsent work to the original project before the starting editor unmounts.
  return () => {
    destination.scopeKey = editable;
    const current = store.get(editable);
    if (current && current === restored) {
      store.pushDraft(editable, current);
      store.delete(editable);
    }
    const pending = store.get(starting);
    if (pending) {
      store.pushDraft(editable, pending);
      store.delete(starting);
    }
    moveLaunchpadQueue(store, starting, editable, "rollback");
  };
}

/**
 * Move local composition before navigation exposes the new thread.
 * `source` is the composer scope the thread was starting in.
 */
export function handoffLaunchpadComposer(
  store: ComposerDraftStore,
  source: string,
  thread: NavigationThreadSummary,
  desktopApi?: DesktopApi,
): void {
  const federationTarget = thread.federation?.ref.target ?? readRendererFederationTarget();
  const target = buildThreadComposerScopeKey(thread.source, thread.id, federationTarget ?? { scope: "local" });
  for (const listener of composerHandoffListeners.get(store) ?? []) listener(source, target);
  getLaunchpadComposerDestination(store, source).scopeKey = target;
  const draft = store.get(source);
  if (draft) {
    store.set(target, draft);
    store.delete(source);
  }
  const parked = [];
  for (let snapshot = store.popDraft(source); snapshot; snapshot = store.popDraft(source)) {
    parked.push(snapshot);
  }
  for (const snapshot of parked.reverse()) store.pushDraft(target, snapshot);

  const turnId = thread.optimisticActiveTurn?.id;
  const queued = store.getQueuedTurns(source).map((entry) => ({
    ...entry,
    // A failed first turn must be resolved before follow-ups can run.
    ...(!turnId && !thread.scheduledStart ? {
      manualReleaseRequired: true,
      holdReason: "Start the first message before releasing this follow-up.",
    } : {}),
    ...(!turnId && thread.scheduledStart ? {
      waitingForScheduledActionId: thread.scheduledStart.actionId,
    } : {}),
    // A paused follow-up waits for Resume instead of steering on its own.
    ...(entry.steerWhenReady && !entry.paused && turnId ? { backendQueuePending: true, steerDelivery: "sending" as const } : {}),
  }));
  store.setQueuedTurns(target, [...store.getQueuedTurns(target), ...queued]);
  store.deleteQueuedTurn(source);

  // Capture the owning thread, never the current selection. The operator may
  // have navigated away while setup ran. Failed/ambiguous submissions stay
  // held for explicit recovery rather than being sent a second time.
  const steer = async (entry: ComposerQueuedTurnSnapshot, expectedTurnId = turnId): Promise<void> => {
    const update = (patch: Partial<ComposerQueuedTurnSnapshot>): void => {
      store.setQueuedTurns(target, store.getQueuedTurns(target).map((current) =>
        current.id === entry.id ? { ...current, ...patch } : current,
      ));
    };
    // Subscribe before submission: a user item can precede the RPC response,
    // and the newly selected Composer may not have mounted yet.
    let settled = false;
    let responseReceived = false;
    let providerQueued = false;
    const matchingUserTurnIds = new Set<string>();
    let endedTurnId: string | undefined;
    let deliveredTurnId = expectedTurnId;
    const holdUnconfirmed = (): void => {
      settled = true;
      unsubscribe?.();
      update({
        backendQueuePending: false,
        steerWhenReady: false,
        steerDelivery: undefined,
        manualReleaseRequired: true,
        holdReason: "The turn ended before delivery was confirmed. Check the transcript before sending again.",
      });
    };
    const unsubscribe = desktopApi?.onAgentEvent?.((event) => {
      const { method } = event.notification;
      const params = event.notification.params as Record<string, unknown>;
      if (
        settled
        || event.backend !== thread.source
        || params.threadId !== thread.id
        || !federationTargetsEqual(event.federationTarget, federationTarget)
      ) return;
      const eventTurnId = params.turnId ?? (params.turn as { id?: string } | undefined)?.id;
      if (typeof eventTurnId !== "string") return;
      const item = params.item as { type?: string } | undefined;
      if (
        method === "item/completed"
        && item?.type === "userMessage"
        && notificationIncludesDraftContent(params, entry)
      ) {
        // ACP next-turn delivery can arrive before its queued response.
        // Remember positive evidence, but only accept another turn after
        // the provider has explicitly claimed next-turn ownership.
        matchingUserTurnIds.add(eventTurnId);
        if (eventTurnId !== deliveredTurnId && !providerQueued) return;
        settled = true;
        unsubscribe?.();
        store.removeQueuedTurnById(target, entry.id);
      } else if (
        (method === "turn/completed" || method === "turn/failed" || method === "turn/cancelled")
        && eventTurnId === deliveredTurnId
        && !providerQueued
      ) {
        endedTurnId = deliveredTurnId;
        // The in-flight request may still return a durable fallback. Let
        // that response establish ownership before converting to recovery.
        if (responseReceived) holdUnconfirmed();
      }
    });
    try {
      if (!desktopApi?.steerTurn || !expectedTurnId || !entry.input?.length) {
        throw new Error("Steering is unavailable. Edit this message to send it again.");
      }
      const response = await desktopApi.steerTurn({
        backend: thread.source,
        federationTarget,
        threadId: thread.id,
        expectedTurnId,
        requestId: entry.id,
        input: entry.input,
        fallback: {
          displayText: entry.text,
          imageAttachments: entry.imageAttachments,
          fileAttachments: entry.fileAttachments,
          turn: {
            input: entry.input,
            executionMode: thread.executionMode,
            model: thread.model,
            reasoningEffort: thread.reasoningEffort,
            serviceTier: thread.serviceTier,
            fastMode: thread.fastMode,
            // Queued with Plan on: the turn this starts, if the first one has
            // ended, plans too.
            ...(entry.collaborationMode ? { collaborationMode: entry.collaborationMode } : {}),
          },
        },
      });
      if (settled) return;
      responseReceived = true;
      providerQueued = response.disposition === "queued";
      deliveredTurnId = response.turnId ?? expectedTurnId;
      if (response.scheduledAction?.status === "failed") {
        throw new Error(response.scheduledAction.errorMessage ?? "The follow-up could not be dispatched.");
      }
      if (response.disposition === "held" || response.disposition === "scheduled") {
        unsubscribe?.();
        update({
          backendQueuePending: false,
          steerWhenReady: false,
          steerDelivery: undefined,
          queueEntryId: response.queueEntryId,
          scheduledActionId: response.scheduledAction?.id,
          manualReleaseRequired: response.disposition === "held",
          holdReason: response.holdReason,
        });
      } else if (providerQueued && matchingUserTurnIds.size > 0) {
        settled = true;
        unsubscribe?.();
        store.removeQueuedTurnById(target, entry.id);
      } else if (!providerQueued && endedTurnId && endedTurnId === deliveredTurnId) {
        holdUnconfirmed();
      } else {
        update({ steerDelivery: "accepted" });
      }
    } catch (error) {
      if (settled) return;
      unsubscribe?.();
      update({
        steerDelivery: undefined,
        backendQueuePending: false,
        steerWhenReady: false,
        manualReleaseRequired: true,
        errorMessage: error instanceof Error ? error.message : String(error),
      });
    }
  };
  if (!turnId && thread.scheduledStart && queued.length > 0) {
    const state = scheduledFirstActionState(store);
    const actionId = thread.scheduledStart.actionId;
    const key = `${target}:${actionId}`;
    const settle = (action: ScheduledFirstActionEvidence): void => {
      const steers: ComposerQueuedTurnSnapshot[] = [];
      store.setQueuedTurns(target, store.getQueuedTurns(target).map((entry) => {
        if (entry.waitingForScheduledActionId !== actionId) return entry;
        const admitted = action.status === "started";
        const steerReady = admitted && entry.steerWhenReady && !entry.paused && action.turnId;
        const next = {
          ...entry,
          waitingForScheduledActionId: undefined,
          ...(steerReady ? { backendQueuePending: true, steerDelivery: "sending" as const } : {}),
          ...(!admitted ? {
            manualReleaseRequired: true,
            holdReason: action.errorMessage ?? "The scheduled first message did not start. Edit this follow-up to send it.",
          } : {}),
        };
        if (steerReady) steers.push(next);
        return next;
      }));
      state.waiting.delete(key);
      void (async () => {
        for (const entry of steers) await steer(entry, action.turnId);
      })();
    };
    state.waiting.set(key, settle);
    const observed = state.observed.get(key);
    if (observed) settle(observed);
  }
  void (async () => {
    for (const entry of queued) {
      if (entry.steerWhenReady && !entry.paused && turnId) await steer(entry);
    }
  })();
}
