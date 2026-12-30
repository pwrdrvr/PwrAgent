import { buildOwnedComposerScopeKey, parseOwnedComposerScopeKey } from "@pwragent/shared/composer-scope";
import { useMemo, useRef } from "react";
import type { JSONContent } from "@tiptap/react";
import type {
  AppServerBackendKind,
  AppServerReviewTarget,
  AppServerTurnInputItem,
  ThreadIdentifier,
} from "@pwragent/shared/contracts/normalized-app-server";
import type {
  ComposerDraftLifecycle,
  ComposerDraftRecoveryCandidate,
  ComposerThreadOwner,
  ComposerTokenMiserSend,
  ListComposerDraftRecoveryCandidatesRequest,
} from "@pwragent/shared/contracts/composer-drafts";
import type { FederationTarget } from "@pwragent/shared/contracts/federation";
import type {
  NavigationLaunchpadFileAttachment,
  NavigationLaunchpadImageAttachment,
} from "@pwragent/shared/contracts/navigation";
import type { ProviderConcurrencyWaitState } from "@pwragent/shared/provider-automation-policy";
import type {
  AppServerCollaborationModeRequest,
  ReviewerSettings,
  ReviewAfterAction,
  ReviewRunMode,
} from "@pwragent/shared/contracts/agent";
import type { ClaudeCodeReviewLevel } from "@pwragent/shared/review-command";
import type { ComposerSkillToken } from "./ComposerInputTypes";
import {
  createComposerErrorDismissalRegistry,
  type ComposerErrorDismissalRegistry,
} from "./composer-error-state";

export type ComposerDraftSnapshot = {
  threadOwner?: ComposerThreadOwner;
  /** Window-local provenance used to remove this draft when its rewind is undone. */
  rewoundPrompt?: boolean;
  draft: string;
  /** null explicitly releases a held send without discarding its draft. */
  tokenMiserSend?: ComposerTokenMiserSend | null;
  editorDocument?: JSONContent;
  imageAttachments: NavigationLaunchpadImageAttachment[];
  /** Path-only file references from drag-and-drop / the file picker. */
  fileAttachments?: NavigationLaunchpadFileAttachment[];
  skillTokens: ComposerSkillToken[];
};

export type ComposerQueuedTurnSnapshot = {
  threadOwner?: ComposerThreadOwner;
  id: string;
  /** Apply this follow-up to the first turn once launchpad setup finishes. */
  steerWhenReady?: boolean;
  /** Keep the handoff visible until the provider publishes its user message. */
  steerDelivery?: "sending" | "accepted";
  /** Wait for positive admission of the scheduled first action, not its due time. */
  waitingForScheduledActionId?: string;
  /** Submission is in flight to the main-process FIFO. */
  backendQueuePending?: boolean;
  /** Main-process FIFO entry once the renderer has handed off dispatch ownership. */
  queueEntryId?: string;
  /** Explicit model override on the owner's queued turn. */
  model?: string;
  /** Owner-clock creation time used to reject older navigation snapshots. */
  queueEntryCreatedAt?: number;
  /**
   * The operator moved this entry and the owner has not answered yet. A queue
   * read that lands first still places the entry in front of this anchor (at
   * the end without one), so the band does not snap back mid-request.
   * `requestId` names the request, so only the latest move of a row
   * settles it.
   */
  pendingMove?: { beforeQueueEntryId?: string; requestId?: number };
  /** Durable main-process scheduled action represented by this renderer chip. */
  scheduledActionId?: string;
  /**
   * The review card this queued review completes when it starts. While the
   * entry waits, the card says so instead of offering Start review again.
   */
  reviewTodoId?: string;
  /** Terminal scheduled action converted into a locally recoverable draft. */
  failedScheduledActionId?: string;
  errorMessage?: string;
  manualReleaseRequired?: boolean;
  holdReason?: string;
  /** Live per-provider concurrency slot wait state when held at capacity. */
  concurrencyWait?: ProviderConcurrencyWaitState;
  /**
   * The operator paused it. Release passes over it, here and in the owner's
   * FIFO, until it is resumed.
   */
  paused?: boolean;
  /** See `ThreadQueuedTurnSummary.pauseRevision`. */
  pauseRevision?: number;
  /** Owner-generated display title for a long message; see `ThreadQueuedTurnSummary`. */
  title?: string;
  input?: AppServerTurnInputItem[];
  /** Plan mode captured when a launchpad follow-up was queued; see `planModeForSend`. */
  collaborationMode?: AppServerCollaborationModeRequest;
  text: string;
  imageAttachments: NavigationLaunchpadImageAttachment[];
  fileAttachments: NavigationLaunchpadFileAttachment[];
  scheduledSendAt?: number;
  reviewCommand?: {
    cwd?: string;
    displayText: string;
    runMode?: ReviewRunMode;
    afterReview?: ReviewAfterAction;
    continuation?: string;
    codeReviewLevel?: ClaudeCodeReviewLevel;
    target: AppServerReviewTarget;
    /**
     * Reviewer picked when the review was queued. Carried here because a
     * scheduled review is projected back into a queued turn and can be
     * released client-side; without it that release would silently fall back
     * to the thread's own provider.
     */
    reviewer?: ReviewerSettings;
  };
};

export type ComposerPendingSteerSnapshot = {
  id: string;
  clearComposerDraftOnAdmission?: boolean;
  /** `"now"` interrupts the running response instead of steering into it. */
  delivery?: "now";
  expectedTurnId: string;
  input?: AppServerTurnInputItem[];
  text: string;
  imageAttachments: NavigationLaunchpadImageAttachment[];
  fileAttachments: NavigationLaunchpadFileAttachment[];
};

let queuedTurnIdSequence = 0;

/**
 * Reserves one renderer-owned identity for a main-process FIFO submission.
 * Every composer surface must mint through the same primitive so the pending
 * projection it shows is the entry the backend later acknowledges.
 */
export function createQueuedTurnId(): string {
  queuedTurnIdSequence += 1;
  return `queued-turn-${Date.now().toString(36)}-${queuedTurnIdSequence.toString(36)}`;
}

/**
 * The one definition of a thread composer's draft scope key. Everything that
 * reads or writes the store — the composer, the queued-turn release loop, the
 * sidebar's draft and queued indicators — has to agree on this string, and
 * before this existed four hand-rolled copies of the template literal did.
 */
export function buildThreadComposerScopeKey(
  backend: AppServerBackendKind,
  threadId: ThreadIdentifier,
  target: FederationTarget = { scope: "local" },
): string {
  return buildOwnedComposerScopeKey({ backend, threadId, target });
}

/**
 * Whether a snapshot holds anything an operator would be sorry to lose. The
 * same test the durable store uses to decide a draft is worth journalling, so
 * "this thread has an unsent draft" and "this draft is recoverable" can never
 * disagree. Whitespace-only text is not content: the composer leaves a
 * trailing newline behind constantly and a chip that lit up for it would be
 * noise.
 */
export function hasComposerDraftContent(
  snapshot: ComposerDraftSnapshot | undefined,
): boolean {
  if (!snapshot) {
    return false;
  }
  return (
    Boolean(snapshot.tokenMiserSend)
    || snapshot.draft.trim().length > 0
    || snapshot.imageAttachments.length > 0
    || (snapshot.fileAttachments?.length ?? 0) > 0
    || snapshot.skillTokens.length > 0
  );
}

function sameComposerDraftValue(left: unknown, right: unknown): boolean {
  return left === right || JSON.stringify(left) === JSON.stringify(right);
}

export function sameComposerSendDraft(left: ComposerDraftSnapshot, right: ComposerDraftSnapshot): boolean {
  return left.draft === right.draft
    && sameComposerDraftValue(left.editorDocument, right.editorDocument)
    && sameComposerDraftValue(left.skillTokens, right.skillTokens)
    && sameComposerDraftValue(left.imageAttachments, right.imageAttachments)
    && sameComposerDraftValue(left.fileAttachments ?? [], right.fileAttachments ?? []);
}

export function reconcileComposerTokenMiserSend(
  before: ComposerDraftSnapshot | undefined,
  after: ComposerDraftSnapshot,
): ComposerDraftSnapshot {
  if (after.tokenMiserSend !== null && before?.tokenMiserSend
      && (!after.tokenMiserSend || before.tokenMiserSend === after.tokenMiserSend)
      && sameComposerSendDraft(before, after)) {
    return { ...after, tokenMiserSend: before.tokenMiserSend };
  }
  if (after.tokenMiserSend === null || (after.tokenMiserSend && before?.tokenMiserSend === after.tokenMiserSend)) {
    const { tokenMiserSend: _released, ...draft } = after;
    return draft;
  }
  return after;
}

export type ComposerDraftHydrationStatus = "memory-only" | "loading" | "ready" | "failed";

export type ComposerDraftStore = {
  errorDismissals?: ComposerErrorDismissalRegistry;
  retainScopeOwner?: (scopeKey: string, owner: ComposerThreadOwner) => () => void;
  getScopeOwner?: (scopeKey: string) => ComposerThreadOwner | undefined;
  delete(scopeKey: string): void;
  get(scopeKey: string): ComposerDraftSnapshot | undefined;
  /**
   * Whether this scope currently holds unsent content — its active draft or
   * anything parked beneath it. Pairs with `subscribeDraftPresence` so
   * surfaces outside the composer can mark a thread as having a draft.
   */
  hasDraftContent(scopeKey: string): boolean;
  /** Local opaque scopes only: no content, and no inferred remote ownership. */
  getDraftScopeKeys(): readonly string[];
  /** Includes off-page local/owner-mirrored queues, independently of navigation. */
  getQueuedScopeKeys(): readonly string[];
  hydrationStatus: ComposerDraftHydrationStatus;
  /**
   * Monotonic counter bumped when a scope *gains or loses* draft content.
   * Deliberately not bumped on every edit: the sidebar only cares whether a
   * draft exists, and a per-keystroke notification would re-render every
   * thread row for the whole time an operator is typing.
   */
  getDraftPresenceVersion(): number;
  subscribeDraftPresence(listener: () => void): () => void;
  /**
   * Every edit to one scope's active draft. The presence channel above is
   * coarse on purpose; this one lets a single surface follow the typing (a
   * sub-thread draft row's title) without waking every other subscriber.
   */
  subscribeDraft?(scopeKey: string, listener: () => void): () => void;
  /** Remove and return the most recently parked draft beneath this scope. */
  popDraft(scopeKey: string): ComposerDraftSnapshot | undefined;
  /** Park a draft beneath this scope's active draft. */
  pushDraft(scopeKey: string, snapshot: ComposerDraftSnapshot): void;
  hydrationVersion?: number;
  deletePendingSteer(scopeKey: string): void;
  deleteQueuedTurn(scopeKey: string): void;
  getPendingSteer(scopeKey: string): ComposerPendingSteerSnapshot | undefined;
  getQueuedTurn(scopeKey: string): ComposerQueuedTurnSnapshot | undefined;
  getQueuedTurns(scopeKey: string): ComposerQueuedTurnSnapshot[];
  /**
   * Monotonic counter bumped whenever the queued-turn map mutates. Pairs
   * with `subscribeQueuedTurns` for `useSyncExternalStore` so surfaces
   * outside the composer (e.g. the sidebar thread rows) can reactively
   * reflect queued/scheduled state that otherwise lives only in a ref Map.
   */
  getQueuedTurnVersion(): number;
  subscribeQueuedTurns(listener: () => void): () => void;
  removeQueuedTurnAt(scopeKey: string, index: number): ComposerQueuedTurnSnapshot | undefined;
  removeQueuedTurnById(scopeKey: string, id: string): ComposerQueuedTurnSnapshot | undefined;
  shiftQueuedTurn(scopeKey: string): ComposerQueuedTurnSnapshot | undefined;
  listRecoveryCandidates?(
    request: ListComposerDraftRecoveryCandidatesRequest,
  ): Promise<ComposerDraftRecoveryCandidate[]>;
  recordHistory?(
    scopeKey: string,
    snapshot: ComposerDraftSnapshot,
    status: ComposerDraftLifecycle,
    sentText?: string,
  ): void;
  setPendingSteer(scopeKey: string, snapshot: ComposerPendingSteerSnapshot): void;
  setQueuedTurn(scopeKey: string, snapshot: ComposerQueuedTurnSnapshot): void;
  setQueuedTurns(scopeKey: string, snapshots: ComposerQueuedTurnSnapshot[]): void;
  set(scopeKey: string, snapshot: ComposerDraftSnapshot): void;
};

export function getQueuedTurnReleaseDelayMs(
  queuedTurn: Pick<ComposerQueuedTurnSnapshot, "scheduledSendAt">,
  now = Date.now(),
): number {
  const scheduledSendAt = queuedTurn.scheduledSendAt;
  if (typeof scheduledSendAt !== "number" || !Number.isFinite(scheduledSendAt)) {
    return 0;
  }
  return Math.max(0, scheduledSendAt - now);
}

export function getNextReleasableQueuedTurn<
  T extends Pick<
    ComposerQueuedTurnSnapshot,
    | "backendQueuePending"
    | "failedScheduledActionId"
    | "queueEntryId"
    | "scheduledActionId"
    | "scheduledSendAt"
    | "manualReleaseRequired"
    | "paused"
    | "waitingForScheduledActionId"
  >,
>(queuedTurns: readonly T[], now = Date.now()): T | undefined {
  for (const queuedTurn of queuedTurns) {
    // A paused turn steps out of line; the turns behind it still go.
    if (queuedTurn.paused) continue;
    // A failed scheduled action is shown so the operator can edit, send or
    // delete it. Releasing it would start the work again each time the thread
    // goes idle, and the sidebar already calls it held, so it holds the turns
    // behind it the way a held row does.
    if (queuedTurn.failedScheduledActionId) return undefined;
    // A backend-owned entry is already in the authoritative FIFO. Local
    // scheduled turns and reviews behind it must not leapfrog that entry.
    if (
      queuedTurn.waitingForScheduledActionId
      || queuedTurn.manualReleaseRequired
      || queuedTurn.backendQueuePending
      || queuedTurn.queueEntryId
      || queuedTurn.scheduledActionId
    ) {
      return undefined;
    }
    if (getQueuedTurnReleaseDelayMs(queuedTurn, now) === 0) {
      return queuedTurn;
    }
  }
  return undefined;
}

export function useComposerDraftStore(): ComposerDraftStore {
  const storeRef = useRef(new Map<string, ComposerDraftSnapshot>());
  const draftStackStoreRef = useRef(new Map<string, ComposerDraftSnapshot[]>());
  const pendingSteerStoreRef = useRef(new Map<string, ComposerPendingSteerSnapshot>());
  const queuedTurnStoreRef = useRef(new Map<string, ComposerQueuedTurnSnapshot[]>());
  const scopeOwnersRef = useRef(new Map<string, Map<string, { owner: ComposerThreadOwner; refs: number }>>());
  // Reactivity bridge for the queued-turn Map. The Map itself is a ref
  // (no React state) so composer writes stay cheap, but subscribers like
  // the sidebar need to know when it changes. Every mutation path below
  // funnels through `notifyQueuedTurnChange`, which bumps the version and
  // fans out to listeners registered via `subscribeQueuedTurns`.
  const queuedTurnVersionRef = useRef(0);
  const queuedTurnListenersRef = useRef(new Set<() => void>());
  // Same reactivity bridge, one level coarser: presence, not content. The
  // set holds every scope key that currently has unsent content, and the
  // version only moves when membership does.
  const draftPresenceRef = useRef(new Set<string>());
  const draftPresenceVersionRef = useRef(0);
  const draftPresenceListenersRef = useRef(new Set<() => void>());
  // Per-scope listeners for `subscribeDraft`, notified on every write.
  const draftListenersRef = useRef(new Map<string, Set<() => void>>());
  const errorDismissalsRef = useRef<ComposerErrorDismissalRegistry | undefined>(undefined);
  if (!errorDismissalsRef.current) {
    errorDismissalsRef.current = createComposerErrorDismissalRegistry();
  }

  return useMemo(() => {
    const getScopeOwner = (scopeKey: string): ComposerThreadOwner | undefined => {
      const owners = new Map<string, ComposerThreadOwner>();
      const encodedOwner = parseOwnedComposerScopeKey(scopeKey);
      if (encodedOwner) owners.set(buildOwnedComposerScopeKey(encodedOwner), encodedOwner);
      for (const registration of scopeOwnersRef.current.get(scopeKey)?.values() ?? []) {
        owners.set(buildOwnedComposerScopeKey(registration.owner), registration.owner);
      }
      for (const snapshot of [
        storeRef.current.get(scopeKey),
        ...(draftStackStoreRef.current.get(scopeKey) ?? []),
        ...(queuedTurnStoreRef.current.get(scopeKey) ?? []),
      ]) {
        if (!snapshot?.threadOwner) continue;
        try {
          owners.set(buildOwnedComposerScopeKey(snapshot.threadOwner), snapshot.threadOwner);
        } catch {
          // Preserve malformed persisted content without authorizing dispatch.
          return undefined;
        }
      }
      return owners.size === 1 ? owners.values().next().value : undefined;
    };
    const tag = <T extends { threadOwner?: ComposerThreadOwner }>(scopeKey: string, snapshot: T): T => {
      const encodedOwner = parseOwnedComposerScopeKey(scopeKey);
      if (encodedOwner && snapshot.threadOwner && buildOwnedComposerScopeKey(snapshot.threadOwner) !== scopeKey) {
        throw new Error("Composer content belongs to another thread owner.");
      }
      const threadOwner = snapshot.threadOwner ?? encodedOwner ?? getScopeOwner(scopeKey);
      return threadOwner && !snapshot.threadOwner ? { ...snapshot, threadOwner } : snapshot;
    };
    const notifyDraftChange = (scopeKey: string): void => {
      for (const listener of draftListenersRef.current.get(scopeKey) ?? []) {
        listener();
      }
    };
    const notifyQueuedTurnChange = (): void => {
      queuedTurnVersionRef.current += 1;
      for (const listener of queuedTurnListenersRef.current) {
        listener();
      }
    };

    // Re-reads both the active draft and the parked stack for one scope and
    // notifies only on a transition. Every mutation path below calls it; the
    // early return is what keeps typing free of re-renders.
    const syncDraftPresence = (scopeKey: string): void => {
      const present =
        hasComposerDraftContent(storeRef.current.get(scopeKey))
        || (draftStackStoreRef.current.get(scopeKey) ?? []).some(
          hasComposerDraftContent,
        );
      if (present === draftPresenceRef.current.has(scopeKey)) {
        return;
      }
      if (present) {
        draftPresenceRef.current.add(scopeKey);
      } else {
        draftPresenceRef.current.delete(scopeKey);
      }
      draftPresenceVersionRef.current += 1;
      for (const listener of draftPresenceListenersRef.current) {
        listener();
      }
    };

    return {
      getScopeOwner,
      retainScopeOwner: (scopeKey, owner) => {
        if (!parseOwnedComposerScopeKey(scopeKey)) return () => undefined;
        if (buildOwnedComposerScopeKey(owner) !== scopeKey) throw new Error("Composer scope belongs to another thread owner.");
        const key = buildOwnedComposerScopeKey(owner);
        const owners = scopeOwnersRef.current.get(scopeKey) ?? new Map();
        const registered = owners.get(key) ?? { owner, refs: 0 };
        registered.refs += 1;
        owners.set(key, registered);
        scopeOwnersRef.current.set(scopeKey, owners);
        return () => {
          registered.refs -= 1;
          if (registered.refs === 0) owners.delete(key);
          if (owners.size === 0) scopeOwnersRef.current.delete(scopeKey);
        };
      },
      delete: (scopeKey) => {
        storeRef.current.delete(scopeKey);
        syncDraftPresence(scopeKey);
        notifyDraftChange(scopeKey);
      },
      get: (scopeKey) => storeRef.current.get(scopeKey),
      hasDraftContent: (scopeKey) => draftPresenceRef.current.has(scopeKey),
      getDraftScopeKeys: () => [...draftPresenceRef.current],
      getQueuedScopeKeys: () => [...queuedTurnStoreRef.current.keys()],
      hydrationStatus: "memory-only",
      getDraftPresenceVersion: () => draftPresenceVersionRef.current,
      subscribeDraftPresence: (listener) => {
        draftPresenceListenersRef.current.add(listener);
        return () => {
          draftPresenceListenersRef.current.delete(listener);
        };
      },
      subscribeDraft: (scopeKey, listener) => {
        const listeners = draftListenersRef.current.get(scopeKey) ?? new Set();
        listeners.add(listener);
        draftListenersRef.current.set(scopeKey, listeners);
        return () => {
          listeners.delete(listener);
          if (listeners.size === 0) draftListenersRef.current.delete(scopeKey);
        };
      },
      // Presence is synced after the pop, so a scope whose only content was
      // the parked draft reads as absent until the composer `set`s the
      // returned snapshot back as the active one. Both happen inside the same
      // React event, so the two notifications batch into one render and the
      // chip does not visibly blink.
      popDraft: (scopeKey) => {
        const current = draftStackStoreRef.current.get(scopeKey) ?? [];
        const restored = current.at(-1);
        if (!restored) {
          return undefined;
        }
        const next = current.slice(0, -1);
        if (next.length === 0) {
          draftStackStoreRef.current.delete(scopeKey);
        } else {
          draftStackStoreRef.current.set(scopeKey, next);
        }
        syncDraftPresence(scopeKey);
        return restored;
      },
      pushDraft: (scopeKey, snapshot) => {
        const current = draftStackStoreRef.current.get(scopeKey) ?? [];
        draftStackStoreRef.current.set(scopeKey, [...current, tag(scopeKey, snapshot)]);
        syncDraftPresence(scopeKey);
      },
      deletePendingSteer: (scopeKey) => {
        pendingSteerStoreRef.current.delete(scopeKey);
      },
      deleteQueuedTurn: (scopeKey) => {
        if (queuedTurnStoreRef.current.delete(scopeKey)) {
          notifyQueuedTurnChange();
        }
      },
      getPendingSteer: (scopeKey) => pendingSteerStoreRef.current.get(scopeKey),
      getQueuedTurn: (scopeKey) => queuedTurnStoreRef.current.get(scopeKey)?.[0],
      getQueuedTurns: (scopeKey) => queuedTurnStoreRef.current.get(scopeKey) ?? [],
      getQueuedTurnVersion: () => queuedTurnVersionRef.current,
      subscribeQueuedTurns: (listener) => {
        queuedTurnListenersRef.current.add(listener);
        return () => {
          queuedTurnListenersRef.current.delete(listener);
        };
      },
      removeQueuedTurnAt: (scopeKey, index) => {
        const current = queuedTurnStoreRef.current.get(scopeKey) ?? [];
        if (index < 0 || index >= current.length) {
          return undefined;
        }
        const next = [...current];
        const [removed] = next.splice(index, 1);
        if (next.length === 0) {
          queuedTurnStoreRef.current.delete(scopeKey);
        } else {
          queuedTurnStoreRef.current.set(scopeKey, next);
        }
        notifyQueuedTurnChange();
        return removed;
      },
      removeQueuedTurnById: (scopeKey, id) => {
        const current = queuedTurnStoreRef.current.get(scopeKey) ?? [];
        const index = current.findIndex((entry) => entry.id === id);
        if (index === -1) {
          return undefined;
        }
        const next = [...current];
        const [removed] = next.splice(index, 1);
        if (next.length === 0) {
          queuedTurnStoreRef.current.delete(scopeKey);
        } else {
          queuedTurnStoreRef.current.set(scopeKey, next);
        }
        notifyQueuedTurnChange();
        return removed;
      },
      shiftQueuedTurn: (scopeKey) => {
        const current = queuedTurnStoreRef.current.get(scopeKey) ?? [];
        const [first, ...rest] = current;
        if (!first) {
          return undefined;
        }
        if (rest.length === 0) {
          queuedTurnStoreRef.current.delete(scopeKey);
        } else {
          queuedTurnStoreRef.current.set(scopeKey, rest);
        }
        notifyQueuedTurnChange();
        return first;
      },
      setPendingSteer: (scopeKey, snapshot) => {
        pendingSteerStoreRef.current.set(scopeKey, snapshot);
      },
      setQueuedTurn: (scopeKey, snapshot) => {
        queuedTurnStoreRef.current.set(scopeKey, [tag(scopeKey, snapshot)]);
        notifyQueuedTurnChange();
      },
      setQueuedTurns: (scopeKey, snapshots) => {
        if (snapshots.length === 0) {
          queuedTurnStoreRef.current.delete(scopeKey);
        } else {
          queuedTurnStoreRef.current.set(scopeKey, snapshots.map((snapshot) => tag(scopeKey, snapshot)));
        }
        notifyQueuedTurnChange();
      },
      set: (scopeKey, snapshot) => {
        const next = reconcileComposerTokenMiserSend(storeRef.current.get(scopeKey), snapshot);
        storeRef.current.set(scopeKey, tag(scopeKey, next));
        syncDraftPresence(scopeKey);
        notifyDraftChange(scopeKey);
      },
      errorDismissals: errorDismissalsRef.current,
    };
  }, []);
}
