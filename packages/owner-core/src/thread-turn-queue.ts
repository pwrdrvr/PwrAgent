import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type {
  AppServerApprovalPolicy,
  AppServerBackendKind,
  AppServerReasoningSummary,
  AppServerThreadMessageOrigin,
  AppServerThreadMessageOriginKind,
  AppServerTurnInputItem,
  ThreadExecutionMode,
  ThreadIdentifier,
} from "@pwragent/shared/contracts/normalized-app-server";
import type { AppServerCollaborationModeRequest, QueueReceipt } from "@pwragent/shared/contracts/agent";
import type { ProjectHeldWakeupSource } from "@pwragent/shared/project-forge-automation";
import type { ProviderConcurrencyWaitState } from "@pwragent/shared/provider-automation-policy";
import { buildThreadIdentityKey } from "@pwragent/shared/contracts/navigation";
import { combinedDeliveryInput } from "@pwragent/shared/combined-delivery";
import { mergeCausalMessagingContext } from "@pwragent/shared/messaging-causal-context";
import {
  classifyTurnConcurrencyTier,
  type ProviderConcurrencyScheduler,
} from "./provider-concurrency-scheduler";
import { transitionQueueAdmission, type QueueAdmission, type QueueAdmissionEvent } from "./queue-admission";
import { combinedTurnInputSource, type TurnInputSource } from "./turn-input-source";

export type ThreadTurnQueueOrigin =
  | "manual"
  | "automation"
  | "messaging"
  | "scheduled";

export type ThreadTurnQueueEntry = {
  routing?: import("@pwragent/shared/turn-routing").TurnRouteTags;
  id: string;
  backend: AppServerBackendKind;
  threadId: ThreadIdentifier;
  origin: ThreadTurnQueueOrigin;
  turnInputSource?: TurnInputSource;
  messageOrigin?: AppServerThreadMessageOrigin;
  delivery?: "queued-steer";
  /** Interrupt priority applies only if this same turn resumes after compaction. */
  interruptTurnId?: string;
  /** An operator edit leaves attribution intact but retires the sender's edit rights. */
  operatorEdited?: true;
  /** Owner-verified files represented by a text manifest in this exact input. */
  verifiedAttachments?: { name: string; sizeBytes: number; sha256: string }[];
  agentMessages?: QueuedAgentMessage[];
  agentMessageOrigins?: AppServerThreadMessageOrigin[];
  input: AppServerTurnInputItem[];
  clientUserMessageId?: string;
  executionMode?: ThreadExecutionMode;
  approvalPolicy?: AppServerApprovalPolicy;
  sandbox?: string;
  model?: string;
  collaborationMode?: AppServerCollaborationModeRequest;
  serviceTier?: string;
  reasoningEffort?: string;
  reasoningSummary?: AppServerReasoningSummary;
  fastMode?: boolean;
  reviewFix?: boolean;
  isCompactCommand?: boolean;
  automationRunId?: string;
  automationName?: string;
  manualReleaseRequired?: boolean;
  holdReason?: string;
  /**
   * The operator held this entry back. Dispatch passes over it to the next
   * entry that is not paused; it keeps its place until it is resumed.
   */
  paused?: boolean;
  /**
   * Counts this entry's pause changes, so a reader holding a newer state can
   * tell an older read of `paused` from a fresh one.
   */
  pauseRevision?: number;
  /**
   * A wake-up held because forge activity in its project is paused. The
   * entry is also `paused`, so the operator's own sends pass it; resuming it
   * sends it and clears this marker.
   */
  projectHold?: ThreadTurnQueueProjectHold;
  /**
   * A quiet restart stopped this thread's turn, and this entry continues it.
   * It sits at the top of the FIFO, and the restart gate decides when it
   * starts and what waits behind it.
   */
  restartContinuation?: true;
  /**
   * Display-only label from `queued-message-title.ts`, set after admission
   * for messages too long to show as typed. Never sent with the turn.
   */
  title?: string;
  /**
   * Set only on the entry handed to `startTurn` / `steerTurn` when several
   * queued messages go out as one delivery: their own ids, in FIFO order.
   * Each id stayed its own immutable entry until this delivery left the
   * FIFO, and each gets its own lifecycle events.
   */
  deliveredEntryIds?: string[];
  /**
   * Set while this entry is held in a per-provider concurrency wait queue.
   * Derived dynamically from the live scheduler; never persisted to SQLite.
   */
  concurrencyWait?: ProviderConcurrencyWaitState;
  createdAt: number;
};

export type ThreadTurnQueueProjectHold = {
  /** `directory:<path>` key of the paused project. */
  directoryKey: string;
  source: ProjectHeldWakeupSource;
  /** One line for the resume list. */
  summary: string;
};

type QueuedAgentMessage = {
  input: AppServerTurnInputItem[];
  origin?: AppServerThreadMessageOrigin;
  receivedAt: number;
  /** Legacy checkpoint metadata. A shared batch cannot be replaced by one sender. */
  replacementHandle?: string;
};

export type ThreadTurnQueueStartResult = {
  backend: AppServerBackendKind;
  threadId: ThreadIdentifier;
  turnId: string;
};

export type ThreadTurnQueueSubmissionResult =
  | {
      status: "started";
      entry: ThreadTurnQueueEntry;
      turnId: string;
    }
  | {
      status: "queued";
      sendPosition?: number;
      queueBlocker?: QueueReceipt["queueBlocker"];
      entry: ThreadTurnQueueEntry;
      position: number;
    };

export type ThreadTurnQueueImmediateSubmissionResult =
  | Extract<ThreadTurnQueueSubmissionResult, { status: "started" }>
  | { status: "busy" };

export type ThreadTurnQueueCancellationResult =
  | {
      disposition: "cancelled";
      entry: ThreadTurnQueueEntry;
    }
  | {
      disposition: "already_admitted";
      entryId: string;
      turnId?: string;
    }
  | {
      disposition: "not_found";
    };

export type ThreadTurnQueueReleaseResult =
  | {
      disposition: "started";
      entryId: string;
      turnId: string;
    }
  | {
      disposition: "blocked";
      entryId: string;
      error: Error;
    }
  | {
      disposition: "busy" | "not_found" | "not_head" | "not_held";
      entryId: string;
    };

// Synchronous precondition under the FIFO mutation lock. Throwing rejects
// just this edit, leaving the queued message and its delivery intact.
export type ThreadTurnQueueEditGuard = (entry: Readonly<ThreadTurnQueueEntry>) => undefined;

export type ThreadTurnQueueMoveResult = {
  disposition: "moved" | "unchanged" | "not_found" | "anchor_not_found" | "held";
  entryId: string;
  /** Dispatch order after the move, when the entry's FIFO still exists. */
  entryIds?: string[];
  backend?: AppServerBackendKind;
  threadId?: ThreadIdentifier;
};

export type ThreadTurnQueuePauseResult = {
  /** `held`: a held entry waits on the operator's Retry and cannot pause. */
  disposition: "updated" | "unchanged" | "not_found" | "held";
  entryId: string;
  /** The entry after the request, while it is still queued. */
  entry?: ThreadTurnQueueEntry;
};

export type ThreadTurnQueueLifecycleEvent =
  | {
      type: "queued";
      entry: ThreadTurnQueueEntry;
      position: number;
      inputUpdated?: boolean;
    }
  | {
      type: "started";
      entry: ThreadTurnQueueEntry;
      turnId: string;
    }
  | {
      type: "failed";
      entry: ThreadTurnQueueEntry;
      error: Error;
    }
  | {
      /**
       * A queued entry could not start and remains at the front of its FIFO.
       * It is held until an operator explicitly retries it.
       */
      type: "blocked";
      entry: ThreadTurnQueueEntry;
      error: Error;
    }
  | {
      type: "held";
      entry: ThreadTurnQueueEntry;
      position: number;
      reason: string;
    }
  | {
      type: "cancelled";
      entry: ThreadTurnQueueEntry;
      reason?: string;
      recheck?: true;
    }
  | {
      type: "terminal";
      entry: ThreadTurnQueueEntry;
      moreMembers?: true;
      turnId?: string;
      status?: string;
    };

export type ThreadTurnQueueOptions = {
  /** Refuse new work synchronously before queue mutation during shutdown. */
  isAdmissionHeld?: () => boolean;
  /** Revalidate owner-generated inputs after claiming the delivery and before the provider call. */
  prepareInput?: (entry: ThreadTurnQueueEntry) => Promise<ThreadTurnQueueEntry["input"]> | undefined;
  startTurn: (entry: ThreadTurnQueueEntry) => Promise<ThreadTurnQueueStartResult>;
  canSteerThread?: (entry: ThreadTurnQueueEntry) => boolean;
  steerTurn?: ThreadTurnQueueSteer;
  /** Discover a steer target before claiming delivery. Undefined leaves the FIFO waiting. */
  prepareSteer?: (entry: ThreadTurnQueueEntry) => Promise<ThreadTurnQueueSteer | undefined>;
  /** A prepared delivery definitively did not send any members. */
  onDispatchNotSent?: (members: readonly ThreadTurnQueueEntry[]) => void;
  isThreadActive?: (params: {
    backend: AppServerBackendKind;
    threadId: ThreadIdentifier;
  }) => boolean;
  /**
   * Whether the backend currently has a registered active turn owning a
   * provider concurrency slot on this thread (distinct from non-turn
   * `isThreadActive` blockers such as checkout restores, workspace moves,
   * or shutdown). When provided, `releasePreAdmittedSlot` preserves slots
   * owned by externally registered active turns while releasing slots
   * blocked only by non-turn activity.
   */
  hasActiveTurn?: (params: {
    backend: AppServerBackendKind;
    threadId: ThreadIdentifier;
  }) => boolean;
  /**
   * Whether a gate outside the queue keeps this entry from starting or
   * steering now (the quiet-restart gate). A held entry keeps its place and
   * starts on a later drain; `drainAll` follows the gate opening.
   */
  isDispatchHeld?: (entry: ThreadTurnQueueDispatchCandidate) => boolean;
  /** Provider quota requires an explicit retry of work held during the cooldown. */
  isQuotaHeld?: (backend: AppServerBackendKind, entry: ThreadTurnQueueDispatchCandidate) => boolean;
  /** Prepare a delivery, or return a permanent refusal, before start/steer or batching. */
  prepareDispatch?: (entry: ThreadTurnQueueEntry) => ThreadTurnQueueEntry | string;
  /** A restored delivery may need a fresh budget slot. Recheck it before batching. */
  needsFreshDispatchSlot?: (entry: ThreadTurnQueueEntry) => boolean;
  /** An optional budget assessment runs while the entry is still in the FIFO. */
  reviewQueuedDispatch?: (entry: ThreadTurnQueueEntry) => Promise<void> | undefined;
  /** Per-provider in-flight concurrency scheduler for idle-thread turn starts. */
  providerConcurrency?: ProviderConcurrencyScheduler;
  /** Called when a thread's dispatch gate opens (suspensions reach zero or admission settles idle). */
  onDispatchAvailable?: (params: {
    backend: AppServerBackendKind;
    threadId: ThreadIdentifier;
  }) => void;
  onLifecycle?: (event: ThreadTurnQueueLifecycleEvent) => void | Promise<void>;
  now?: () => number;
};

type ThreadTurnQueueSteer = (entry: ThreadTurnQueueEntry) => Promise<ThreadTurnQueueStartResult | "retry" | undefined>;

// The id survives a quiet restart. An entry without its owner's in-memory
// guard must go back for evaluation, never send its saved prompt unchecked.
const GUARDED_ENTRY_PREFIX = "thread-turn:guarded:";
type DispatchGuard = {
  prepare: () => Promise<boolean>;
  current: () => boolean;
};

export class ThreadTurnQueueDispatchRefused extends Error {}
/** The owning feature withdrew this delivery before it reached the provider. */
export class ThreadTurnQueueDispatchCancelled extends Error {}
/** Another turn took the thread before provider dispatch. Retry on its next idle notification. */
export class ThreadTurnQueueDispatchBusy extends Error {}

export const QUOTA_HOLD_REASON = "The provider reported a quota limit. Retry this message after the hold expires.";

function quotaHeldEntry(entry: ThreadTurnQueueEntry): ThreadTurnQueueEntry {
  return { ...entry, manualReleaseRequired: true, holdReason: QUOTA_HOLD_REASON };
}

/** The provider was never sent this delivery. Keep it queued for operator retry. */
export class ThreadTurnQueueDispatchDeferred extends Error {
  constructor(readonly until: number) {
    super(`Provider dispatch held until ${new Date(until).toISOString()} because of a quota limit.`);
  }
}

function isRetryableDispatch(error: unknown): boolean {
  return error instanceof ThreadTurnQueueDispatchDeferred || error instanceof ThreadTurnQueueDispatchBusy;
}

/** An entry about to start, or a thread a new entry would start on. */
export type ThreadTurnQueueDispatchCandidate = {
  backend: AppServerBackendKind;
  threadId: ThreadIdentifier;
  id?: string;
  model?: string;
  restartContinuation?: true;
};

type RunningEntry = {
  entry: ThreadTurnQueueEntry;
  turnId?: string;
  publishingTerminal?: true;
  /** The queued entries a combined `entry` delivered; each hears the terminal. */
  members?: readonly ThreadTurnQueueEntry[];
};

type ThreadTurnQueueReleaseParams = {
  backend: AppServerBackendKind;
  threadId: ThreadIdentifier;
  turnId?: string;
  status?: string;
  errorMessage?: string;
  timedQuotaHold?: boolean;
};

type AdmittedEntry = {
  entryId: string;
  turnId?: string;
};

type StartNextResult = "none" | "started" | "blocked";

const RECENT_ADMITTED_ENTRY_LIMIT = 1_000;
const RECENT_TERMINAL_TURN_LIMIT = 1_000;

function sameAcceptance(left: ThreadTurnQueueEntry, right: ThreadTurnQueueEntry): boolean {
  const fields = [
    "backend", "threadId", "origin", "turnInputSource", "messageOrigin", "delivery", "interruptTurnId", "input",
    "executionMode", "approvalPolicy", "sandbox", "model", "collaborationMode",
    "serviceTier", "reasoningEffort", "reasoningSummary", "fastMode", "clientUserMessageId",
    "reviewFix", "automationRunId", "automationName",
    "agentMessages", "agentMessageOrigins", "restartContinuation",
  ] as const;
  return isDeepStrictEqual(
    structuredClone(fields.map(field => left[field])),
    structuredClone(fields.map(field => right[field])),
  );
}

const TURN_SETTING_FIELDS = [
  "executionMode", "approvalPolicy", "sandbox", "model", "collaborationMode",
  "serviceTier", "reasoningEffort", "reasoningSummary", "fastMode",
] as const;

/**
 * Whether a message can join a batch: a batch runs under one set of turn
 * settings and one operator approval, so every message in it must ask for
 * the same ones.
 */
function sharesTurnTerms(
  batch: ThreadTurnQueueEntry,
  message: Pick<ThreadTurnQueueEntry, (typeof TURN_SETTING_FIELDS)[number] | "messageOrigin">,
): boolean {
  return TURN_SETTING_FIELDS.every(field => isDeepStrictEqual(batch[field], message[field]))
    && Boolean(batch.messageOrigin?.operatorApproved) === Boolean(message.messageOrigin?.operatorApproved);
}

function sentBy(
  source: AppServerThreadMessageOrigin["sourceThread"],
  sender: NonNullable<AppServerThreadMessageOrigin["sourceThread"]>,
): boolean {
  return source?.backend === sender.backend && source.threadId === sender.threadId
    && source.instanceId === sender.instanceId;
}

/** At most this many queued messages go out as one delivery. */
export const COMBINED_DELIVERY_MAX_MESSAGES = 20;
/** At most about this much text goes out as one delivery. */
export const COMBINED_DELIVERY_MAX_TEXT_CHARS = 48_000;

const COMBINABLE_ORIGIN_KINDS: ReadonlySet<AppServerThreadMessageOriginKind> = new Set([
  "agent", "sub-agent", "pwragent",
]);

/**
 * Whether a message comes from an agent, a monitor or PwrAgent itself, and so
 * joins a running turn instead of waiting for its own. A restart's
 * continuation and a compaction recovery have their own delivery paths.
 * A review's Auto-fix and a PR Auto-fix repair are their own turns by
 * design: they must not interrupt work the operator started, and their
 * owners track that turn by its queue events. A PR watch's wake is ordinary
 * PwrAgent traffic. Operator and messaging-app sends are human and keep
 * their own turns.
 */
export function isSteerableAgentTraffic(origin: AppServerThreadMessageOrigin | undefined): boolean {
  return Boolean(origin && COMBINABLE_ORIGIN_KINDS.has(origin.kind))
    && origin?.systemReason !== "app-restart"
    && origin?.systemReason !== "compaction-recovery"
    // A `/compact` must arrive alone: shared with other text it is not a command.
    && origin?.systemReason !== "auto-compaction"
    // A turn-recovery continuation starts its own clean turn.
    && origin?.systemReason !== "turn-recovery"
    && !origin?.reviewAutoFix
    && origin?.prAutomation?.kind !== "auto-fix";
}

/** Whether this queued entry may share a delivery with its neighbors. */
function isCombinableEntry(entry: ThreadTurnQueueEntry): boolean {
  return entry.delivery === "queued-steer"
    && entry.interruptTurnId === undefined
    && entry.agentMessages === undefined
    && !entry.restartContinuation
    && !entry.projectHold
    && !entry.reviewFix
    && isSteerableAgentTraffic(entry.messageOrigin);
}

/** Why a queued entry does not go out with the delivery ahead of it. */
export type QueuedDeliveryBoundary =
  | "human"
  | "own-turn"
  | "settings"
  | "approval"
  | "paused"
  | "held"
  | "limit";

/** One delivery the FIFO will make, in order, as it stands now. */
export type QueuedDeliveryGroup = {
  entryIds: string[];
  /** Agent, monitor or PwrAgent messages: they join a running turn. */
  steerable: boolean;
  /** Why the first entry here does not join the group before it. */
  boundary?: QueuedDeliveryBoundary;
};

function entryTextChars(entry: Pick<ThreadTurnQueueEntry, "input">): number {
  return entry.input.reduce((total, item) => total + (item.type === "text" ? item.text.length : 0), 0);
}

function boundaryFor(entry: ThreadTurnQueueEntry): QueuedDeliveryBoundary | undefined {
  if (entry.paused) return "paused";
  if (entry.manualReleaseRequired) return "held";
  if (isCombinableEntry(entry)) return undefined;
  if (!isSteerableAgentTraffic(entry.messageOrigin)) return "human";
  return TURN_SETTING_FIELDS.some((field) => entry[field] !== undefined) ? "settings" : "own-turn";
}

/**
 * The deliveries this FIFO makes, in order: each contiguous run of agent,
 * monitor and PwrAgent messages that share turn terms goes out together, up
 * to the size cap. Anything else goes out alone. Paused and held rows are
 * their own groups and end the run they interrupt; dispatch passes over a
 * paused row and waits at a held one, as it does for a single entry.
 *
 * Dispatch takes its next delivery from here, and the queue view shows the
 * same plan, so what the operator sees is what will be sent.
 */
export function planQueuedDeliveries(
  queue: readonly ThreadTurnQueueEntry[],
  options?: {
    /** Stop once this many groups are complete; dispatch needs only the first. */
    maxGroups?: number;
  },
): QueuedDeliveryGroup[] {
  const groups: QueuedDeliveryGroup[] = [];
  const full = () => options?.maxGroups !== undefined && groups.length >= options.maxGroups;
  let run: { head: ThreadTurnQueueEntry; group: QueuedDeliveryGroup; chars: number } | undefined;
  // Why the last group stood alone: a run that follows it starts for the
  // same reason.
  let previousBoundary: QueuedDeliveryBoundary | undefined;
  for (const entry of queue) {
    const boundary = boundaryFor(entry);
    if (boundary) {
      if (full()) break;
      groups.push({
        entryIds: [entry.id],
        steerable: !entry.reviewFix && isSteerableAgentTraffic(entry.messageOrigin),
        boundary,
      });
      run = undefined;
      previousBoundary = boundary;
      continue;
    }
    const chars = entryTextChars(entry);
    const head = run?.head;
    const reason: QueuedDeliveryBoundary | undefined = !run || !head
      ? previousBoundary
      : !sharesTurnTerms(head, entry)
        ? TURN_SETTING_FIELDS.every((field) => isDeepStrictEqual(head[field], entry[field])) ? "approval" : "settings"
        : run.group.entryIds.length >= COMBINED_DELIVERY_MAX_MESSAGES
          || run.chars + chars > COMBINED_DELIVERY_MAX_TEXT_CHARS
          ? "limit"
          : undefined;
    if (run && !reason) {
      run.group.entryIds.push(entry.id);
      run.chars += chars;
      continue;
    }
    if (full()) break;
    run = { head: entry, group: { entryIds: [entry.id], steerable: true, ...(reason ? { boundary: reason } : {}) }, chars };
    groups.push(run.group);
  }
  return groups;
}

/**
 * The origin a combined delivery runs under. Members share turn terms, so
 * their approval is one value. A per-message marker (a to-do, a dependency,
 * a correspondence id) stays on its own member's events, never on the group.
 */
function combinedOrigin(members: readonly ThreadTurnQueueEntry[]): AppServerThreadMessageOrigin {
  const head = members[0]!.messageOrigin!;
  const kinds = new Set(members.map((member) => member.messageOrigin?.kind));
  const senders = new Set(members.map((member) => {
    const source = member.messageOrigin?.sourceThread;
    return source ? JSON.stringify([source.backend, source.threadId, source.instanceId]) : "";
  }));
  const source = senders.size === 1 ? head.sourceThread : undefined;
  return {
    kind: kinds.size === 1 ? head.kind : "agent",
    ...(head.operatorApproved ? { operatorApproved: true } : {}),
    ...(source ? {
      sourceThread: {
        backend: source.backend,
        threadId: source.threadId,
        ...(source.instanceId ? { instanceId: source.instanceId } : {}),
        ...(source.instanceLabel ? { instanceLabel: source.instanceLabel } : {}),
        ...(source.celestialIcon ? { celestialIcon: source.celestialIcon } : {}),
        ...(source.title ? { title: source.title } : {}),
      },
    } : {}),
    ...mergeCausalMessagingContext(members.map((member) => member.messageOrigin)),
    // Each sender's own card in the transcript, without their text.
    deliveredMessages: members.map((member) => ({
      origin: structuredClone(member.messageOrigin!),
      receivedAt: member.createdAt,
      inputItemCount: member.input.length,
    })),
  };
}

/** The entry `startTurn` / `steerTurn` receives for several members. */
function combineQueuedDelivery(members: readonly ThreadTurnQueueEntry[]): ThreadTurnQueueEntry {
  const [head] = members;
  if (members.length === 1) return head!;
  const { title: _title, ...base } = head!;
  return {
    ...base,
    ...(members.some((member) => member.reviewFix) ? { reviewFix: true } : {}),
    input: combinedDeliveryInput(members),
    turnInputSource: combinedTurnInputSource(members),
    messageOrigin: combinedOrigin(members),
    agentMessages: members.map((member) => ({
      input: structuredClone(member.input),
      ...(member.messageOrigin ? { origin: structuredClone(member.messageOrigin) } : {}),
      receivedAt: member.createdAt,
    })),
    agentMessageOrigins: members.flatMap((member) => member.messageOrigin ? [structuredClone(member.messageOrigin)] : []),
    deliveredEntryIds: members.map((member) => member.id),
  };
}

// Goal activations occupy a FIFO slot but appear only on the goal, never in the composer.
const GOAL_ACTIVATION_PREFIX = "codex-goal:";

export function createGoalActivationEntryId(): string {
  return `${GOAL_ACTIVATION_PREFIX}${randomUUID()}`;
}

export function isGoalActivationEntry(entryId?: string): boolean {
  return entryId?.startsWith(GOAL_ACTIVATION_PREFIX) === true;
}

function skipsComposerPosition(entry: ThreadTurnQueueEntry): boolean {
  return Boolean(entry.paused) || isGoalActivationEntry(entry.id);
}

/** Whether the FIFO holds an entry that dispatch would start. */
function hasWaitingEntry(queue: readonly ThreadTurnQueueEntry[]): boolean {
  return queue.some((entry) => !entry.paused);
}

/** The entry dispatch starts next: the first one that is not paused. */
function nextWaitingIndex(queue: readonly ThreadTurnQueueEntry[]): number {
  return queue.findIndex((entry) => !entry.paused);
}

class ThreadTurnFifo {
  readonly entries: ThreadTurnQueueEntry[] = [];
  private readonly idCounts = new Map<string, number>();
  private skippedCount = 0;

  /** Tail admissions need no scan of the messages ahead of them. */
  skippedBefore(index: number): number {
    if (!this.skippedCount || index === this.entries.length - 1) return this.skippedCount;
    let count = 0;
    for (let i = 0; i < index; i++) if (skipsComposerPosition(this.entries[i]!)) count++;
    return count;
  }

  updatePause(index: number, entry: ThreadTurnQueueEntry): void {
    this.skippedCount += Number(skipsComposerPosition(entry)) - Number(skipsComposerPosition(this.entries[index]!));
    this.entries[index] = entry;
  }

  has(id: string): boolean {
    return this.idCounts.has(id);
  }

  insert(entry: ThreadTurnQueueEntry, index = this.entries.length): void {
    this.entries.splice(index, 0, entry);
    if (skipsComposerPosition(entry)) this.skippedCount++;
    this.idCounts.set(entry.id, (this.idCounts.get(entry.id) ?? 0) + 1);
  }

  remove(index: number, count: number): ThreadTurnQueueEntry[] {
    const removed = this.entries.splice(index, count);
    for (const entry of removed) {
      if (skipsComposerPosition(entry)) this.skippedCount--;
      const remaining = this.idCounts.get(entry.id)! - 1;
      if (remaining === 0) this.idCounts.delete(entry.id);
      else this.idCounts.set(entry.id, remaining);
    }
    return removed;
  }
}

/**
 * Puts an entry that could not start back where it was: right after the
 * paused entry it sat behind, or at the front when none did. Its neighbors
 * keep their order even if that entry was resumed or new ones arrived while
 * the start was in flight. If that entry has gone, the restored one goes in
 * front of the first entry that is not paused.
 */
function restoreAfter(
  fifo: ThreadTurnFifo,
  entry: ThreadTurnQueueEntry,
  previousId: string | undefined,
): void {
  if (previousId === undefined) {
    fifo.insert(entry, 0);
    return;
  }
  const queue = fifo.entries;
  const previous = queue.findIndex((candidate) => candidate.id === previousId);
  const index = previous >= 0 ? previous + 1 : nextWaitingIndex(queue);
  fifo.insert(entry, index < 0 ? queue.length : index);
}

export class ThreadTurnQueue {
  private readonly dispatchGuards = new Map<string, DispatchGuard>();
  private readonly queuedEntries = new Map<string, ThreadTurnFifo>();
  // Controls can replace or release a row's current hold. Retain only the
  // original held admission intent until cancellation or native acceptance;
  // an ordinary row covered by a FIFO hold never acquires that intent.
  private readonly heldAdmissionReasons = new Map<string, string>();
  private readonly admissions = new Map<string, QueueAdmission>();
  private readonly steerPreflights = new Set<string>();
  private readonly preAdmittedSlots = new Map<
    string,
    { backend: AppServerBackendKind; threadId: ThreadIdentifier }
  >();
  private readonly runningEntries = new Map<string, RunningEntry>();
  private readonly recentlyAdmittedEntries = new Map<string, AdmittedEntry>();
  private readonly recentlyProcessedTerminals = new Set<string>();
  private readonly settlingKeys = new Set<string>();
  private readonly releasingCounts = new Map<string, number>();
  private readonly pendingFailureHolds = new Map<string, { turnId: string; errorMessage?: string }>();
  private readonly pendingReleaseKeys = new Set<string>();
  /**
   * Why each held FIFO is held, oldest first. Kinds of hold release
   * differently: unlocking drops only a lock's refusal, and Retry drops
   * them all. Each held entry keeps the reason it was held for. `revision`
   * changes with each hold, so a start in flight can tell one arrived.
   */
  private readonly heldQueues = new Map<string, { reasons: string[]; revision: number }>();
  private holdRevision = 0;
  private readonly dispatchSuspensions = new Map<string, number>();
  private readonly mutationTails = new Map<string, Promise<void>>();
  private readonly pendingSteerDrains = new Set<symbol>();
  private readonly drainTimers = new Map<string, ReturnType<typeof setImmediate>>();
  private closed = false;

  constructor(private readonly options: ThreadTurnQueueOptions) {}

  private assertAdmission(): void {
    if (this.options.isAdmissionHeld?.()) {
      throw new Error("PwrAgent is restarting. Retry after it relaunches; this message was not accepted.");
    }
  }


  /** Suspend the entire FIFO before awaiting an edit, including queued editors. */
  async withDispatchSuspended<T>(
    params: { backend: AppServerBackendKind; threadId: ThreadIdentifier },
    edit: () => T | Promise<T>,
  ): Promise<T> {
    const key = this.keyFor(params);
    const resume = this.suspendDispatch(params);
    const previous = this.mutationTails.get(key) ?? Promise.resolve();
    let unlock!: () => void;
    const tail = new Promise<void>((resolve) => { unlock = resolve; });
    this.mutationTails.set(key, tail);
    try {
      await previous;
      return await edit();
    } finally {
      unlock();
      if (this.mutationTails.get(key) === tail) this.mutationTails.delete(key);
      resume();
    }
  }

  /** Pause dispatch across a turn boundary while keeping queue edits available. */
  suspendDispatch(params: { backend: AppServerBackendKind; threadId: ThreadIdentifier }): () => void {
    const key = this.keyFor(params);
    this.dispatchSuspensions.set(key, (this.dispatchSuspensions.get(key) ?? 0) + 1);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const remaining = this.dispatchSuspensions.get(key)! - 1;
      if (remaining) this.dispatchSuspensions.set(key, remaining);
      else {
        this.dispatchSuspensions.delete(key);
        this.notifyDispatchAvailable({ backend: params.backend, threadId: params.threadId });
        if (!this.dispatchSuspensions.has(key)) this.scheduleDrain(key);
      }
    };
  }

  /**
   * Admits one message that joins the running turn once it reaches the FIFO
   * head, and otherwise starts the next turn, as a composer reply that steers
   * would. It is its own immutable entry. An agent, monitor or PwrAgent
   * message may share its delivery with neighbors at dispatch
   * (`planQueuedDeliveries`), never its queue identity.
   */
  async submitSteer(
    input: Omit<ThreadTurnQueueEntry, "id" | "createdAt" | "delivery" | "agentMessages"> &
      Partial<Pick<ThreadTurnQueueEntry, "id" | "createdAt">>,
    options?: { deferStart?: boolean; onAdmission?: () => void; guard?: DispatchGuard },
  ): Promise<ThreadTurnQueueSubmissionResult> {
    return await this.withDispatchSuspended(input, async () => {
      this.assertAdmission();
      const key = this.keyFor(input);
      const fifo = this.fifoFor(key);
      const queue = fifo.entries;
      const holdReason = this.joiningHoldReason(key, input);
      const guard = options?.guard;
      if (guard && input.id !== undefined) throw new Error("Guarded deliveries require a queue-owned id");
      const entry: ThreadTurnQueueEntry = {
        ...input,
        id: input.id ?? `${guard ? GUARDED_ENTRY_PREFIX : "thread-turn:"}${randomUUID()}`,
        createdAt: input.createdAt ?? this.now(),
        delivery: "queued-steer",
        ...(holdReason ? { manualReleaseRequired: true, holdReason } : {}),
      };
      // A caller that names its entry, such as a decision-batch wake, may
      // retry while it still waits. The retry finds its original acceptance;
      // the FIFO never holds two entries under one id. (An id that already
      // left the FIFO may be admitted again: a refused workspace retry does.)
      const existing = input.id === undefined ? undefined : this.findQueuedEntry(input.id);
      if (existing) {
        if (!sameAcceptance(existing.entry, entry)) {
          throw new Error(`Queued turn id ${entry.id} was reused with different input or ownership`);
        }
        options?.onAdmission?.();
        return { status: "queued", entry: existing.entry, position: existing.position };
      }
      let heldWaitState: ProviderConcurrencyWaitState | undefined;
      if (
        !guard && !options?.deferStart
        && !hasWaitingEntry(queue)
        && this.dispatchSuspensions.get(key) === 1
        && !this.admissions.has(key)
        && !this.runningEntries.has(key)
        && !holdReason
        && !(this.options.isThreadActive?.(entry) ?? false)
        && !this.isDispatchHeld(entry)
      ) {
        const slot = this.tryAcquireConcurrencySlot(entry, key);
        if (slot.admitted) {
          const starting = this.startEntry(entry);
          options?.onAdmission?.();
          try {
            const started = await starting;
            return { status: "started", entry, turnId: started.turnId };
          } catch (error) {
            if (slot.acquired) {
              this.options.providerConcurrency?.releaseSlot(entry.backend, key, "failed");
            }
            if (!isRetryableDispatch(error)) throw error;
            this.options.onDispatchNotSent?.([entry]);
            const queuedEntry = this.holdForQuota(key, this.heldByQueue(key, entry), error instanceof ThreadTurnQueueDispatchDeferred);
            // Cancellation can remove the last paused row while dispatch awaits.
            this.fifoFor(key).insert(queuedEntry, 0);
            await this.emitAdmission(queuedEntry, 1);
            return { status: "queued", entry: queuedEntry, position: 1 };
          }
        }
        heldWaitState = slot.waitState;
      }
      // The drain that ends this suspension steers it when it is the head.
      const baseQueued = this.holdForQuota(key, entry);
      const queuedEntry = heldWaitState
        ? { ...baseQueued, concurrencyWait: heldWaitState }
        : baseQueued;
      if (guard) this.dispatchGuards.set(entry.id, guard);
      fifo.insert(queuedEntry);
      options?.onAdmission?.();
      const position = queue.length;
      await this.emitAdmission(queuedEntry, position);
      return { status: "queued", entry: queuedEntry, position };
    });
  }

  close(): void {
    this.closed = true;
    this.heldAdmissionReasons.clear();
    this.dispatchGuards.clear();
    for (const timer of this.drainTimers.values()) clearImmediate(timer);
    this.drainTimers.clear();
    this.pendingSteerDrains.clear();
    for (const [key, info] of this.preAdmittedSlots) {
      this.releasePreAdmittedSlot(key, info);
    }
    this.preAdmittedSlots.clear();
    if (this.options.providerConcurrency) {
      for (const fifo of this.queuedEntries.values()) {
        for (const entry of fifo.entries) {
          this.options.providerConcurrency.cancelWait(entry.id);
        }
      }
    }
  }

  async submit(
    input: Omit<ThreadTurnQueueEntry, "id" | "createdAt"> &
      Partial<Pick<ThreadTurnQueueEntry, "id" | "createdAt">>,
    options?: {
      onAdmission?: () => void;
      /** Zero-based replacement position captured under withDispatchSuspended. */
      queueIndex?: number;
    },
  ): Promise<ThreadTurnQueueSubmissionResult> {
    const entry: ThreadTurnQueueEntry = {
      ...input,
      id: input.id ?? `thread-turn:${randomUUID()}`,
      createdAt: input.createdAt ?? this.now(),
    };
    const existing = this.findQueuedEntry(entry.id);
    if (existing) {
      // Controls and display titles can change while this acceptance waits.
      // A retry must still name exactly its original input and owner facts.
      if (!sameAcceptance(existing.entry, entry)) {
        throw new Error(`Queued turn id ${entry.id} was reused with different input or ownership`);
      }
      options?.onAdmission?.();
      return { status: "queued", entry: existing.entry, position: existing.position };
    }
    if (this.recentlyAdmittedEntries.has(entry.id)) {
      throw new Error(`Queued turn identity ${entry.id} was already admitted`);
    }
    this.assertAdmission();
    const key = this.keyFor(entry);

    let positionAfterDeferral: number | undefined;
    let quotaDeferred = false;
    let heldWaitState: ProviderConcurrencyWaitState | undefined;
    if (this.canStartImmediately(entry)) {
      const slot = this.tryAcquireConcurrencySlot(entry, key);
      if (slot.admitted) {
        const starting = this.startEntry(entry);
        options?.onAdmission?.();
        try {
          const started = await starting;
          return { status: "started", entry, turnId: started.turnId };
        } catch (error) {
          if (slot.acquired) {
            this.options.providerConcurrency?.releaseSlot(entry.backend, key, "failed");
          }
          if (!isRetryableDispatch(error)) throw error;
          this.options.onDispatchNotSent?.([entry]);
          positionAfterDeferral = 0;
          quotaDeferred = error instanceof ThreadTurnQueueDispatchDeferred;
        }
      } else {
        heldWaitState = slot.waitState;
      }
    }
    const fifo = this.fifoFor(key);
    const baseQueued = this.holdForQuota(key, this.heldByQueue(key, entry), quotaDeferred);
    const queuedEntry = heldWaitState
      ? { ...baseQueued, concurrencyWait: heldWaitState }
      : baseQueued;
    const index = Math.min(positionAfterDeferral ?? options?.queueIndex ?? fifo.entries.length, fifo.entries.length);
    fifo.insert(queuedEntry, index);
    if (positionAfterDeferral === undefined) options?.onAdmission?.();
    const position = index + 1;
    await this.emitAdmission(queuedEntry, position);
    return { status: "queued", entry: queuedEntry, position };
  }

  async submitHeld(
    input: Omit<ThreadTurnQueueEntry, "id" | "createdAt"> &
      Partial<Pick<ThreadTurnQueueEntry, "id" | "createdAt">>,
    reason: string,
    options?: {
      onAdmission?: () => void;
      /** Zero-based replacement position captured under withDispatchSuspended. */
      queueIndex?: number;
    },
  ): Promise<Extract<ThreadTurnQueueSubmissionResult, { status: "queued" }>> {
    const entry: ThreadTurnQueueEntry = {
      ...input,
      id: input.id ?? `thread-turn:${randomUUID()}`,
      createdAt: input.createdAt ?? this.now(),
      manualReleaseRequired: true,
      holdReason: reason,
    };
    const existing = this.findQueuedEntry(entry.id);
    if (existing) {
      if (
        this.heldAdmissionReasons.get(entry.id) !== reason
        || !sameAcceptance(existing.entry, entry)
      ) {
        throw new Error(`Queued turn id ${entry.id} was reused with different input, ownership or hold intent`);
      }
      options?.onAdmission?.();
      return {
        status: "queued",
        entry: existing.entry,
        position: existing.position,
      };
    }

    if (this.recentlyAdmittedEntries.has(entry.id)) {
      throw new Error(`Queued turn identity ${entry.id} was already admitted`);
    }

    this.assertAdmission();
    const key = this.keyFor(entry);
    const fifo = this.fifoFor(key);
    const queue = fifo.entries;
    // On a held FIFO a held entry joins the back, so held entries go in the
    // order they arrived. Otherwise it goes ahead of the turns waiting, and
    // its hold then covers them, though never ahead of a restart continuation.
    const leadingContinuations = queue.findIndex((queued) => !queued.restartContinuation);
    const index = options?.queueIndex ?? (this.heldQueues.has(key)
      ? queue.length
      : leadingContinuations < 0 ? queue.length : leadingContinuations);
    this.heldAdmissionReasons.set(entry.id, reason);
    this.addHoldReason(key, reason);
    fifo.insert(entry, index);
    options?.onAdmission?.();
    // Entries already held keep their own reason, so each still releases
    // the way it was held. Cover the pre-existing FIFO before any publication
    // can cancel this new row and drain its unreviewed successors.
    await this.holdQueue(key, reason, { keepHeld: true });
    const held = this.findQueuedEntry(entry.id);
    // A hold observer can cancel, release or replace this row. Its newer
    // event owns the projection; do not publish this admission over it.
    if (held?.entry === entry) {
      await this.emit({ type: "queued", entry, position: held.position });
    }
    const current = this.findQueuedEntry(entry.id);
    return {
      status: "queued",
      entry: current?.entry ?? entry,
      position: current?.position ?? index + 1,
    };
  }

  /**
   * Queue a wake-up that its paused project holds. Unlike `submitHeld`, this
   * holds only the entry: it waits paused at the back of the FIFO, so turns
   * the operator sends start or queue as usual. Reusing an id that is still
   * queued returns that entry.
   */
  async submitProjectHeld(
    input: Omit<ThreadTurnQueueEntry, "id" | "createdAt" | "paused" | "pauseRevision" | "holdReason" | "projectHold"> &
      Partial<Pick<ThreadTurnQueueEntry, "id" | "createdAt">>,
    hold: { reason: string; projectHold: ThreadTurnQueueProjectHold },
    options?: { onAdmission?: () => void },
  ): Promise<Extract<ThreadTurnQueueSubmissionResult, { status: "queued" }>> {
    const entry: ThreadTurnQueueEntry = {
      ...input,
      id: input.id ?? `thread-turn:${randomUUID()}`,
      createdAt: input.createdAt ?? this.now(),
      paused: true,
      pauseRevision: 1,
      holdReason: hold.reason,
      projectHold: hold.projectHold,
    };
    const existing = this.findQueuedEntry(entry.id);
    if (existing) {
      options?.onAdmission?.();
      return { status: "queued", entry: existing.entry, position: existing.position };
    }
    this.assertAdmission();
    const fifo = this.fifoFor(this.keyFor(entry));
    fifo.insert(entry);
    options?.onAdmission?.();
    const position = fifo.entries.length;
    await this.emit({ type: "queued", entry, position });
    return { status: "queued", entry, position };
  }

  /**
   * Puts back project-held wake-ups that an earlier process held, at
   * startup and before any window reads the queue, so it emits nothing.
   * They wait paused at the back of their FIFOs in hold order. An id that
   * is already queued is skipped.
   */
  restoreProjectHeld(
    entries: ReadonlyArray<Omit<ThreadTurnQueueEntry, "paused" | "pauseRevision"> & {
      holdReason: string;
      projectHold: ThreadTurnQueueProjectHold;
    }>,
  ): ThreadTurnQueueEntry[] {
    const restored: ThreadTurnQueueEntry[] = [];
    for (const input of [...entries].sort((left, right) => left.createdAt - right.createdAt)) {
      if (this.findQueuedEntry(input.id)) continue;
      const entry: ThreadTurnQueueEntry = { ...input, paused: true, pauseRevision: 1 };
      this.fifoFor(this.keyFor(entry)).insert(entry);
      restored.push(entry);
    }
    return restored;
  }

  /**
   * Atomically reject instead of queueing when the thread is busy. The
   * availability check and admission attempt claim happen in the same JS turn,
   * so another submit cannot slip between them and push this entry on deck.
   */
  async submitIfIdle(
    input: Omit<ThreadTurnQueueEntry, "id" | "createdAt"> &
      Partial<Pick<ThreadTurnQueueEntry, "id" | "createdAt">>,
    options?: {
      onAdmission?: () => void;
      /** Allow a review Auto-fix handoff to run ahead of waiting FIFO entries. */
      bypassWaitingQueue?: boolean;
      /** Caller-owned dispatch suspensions that should not block this submission. */
      ignoreDispatchSuspensionCount?: number;
    },
  ): Promise<ThreadTurnQueueImmediateSubmissionResult> {
    if (this.options.isAdmissionHeld?.()) return { status: "busy" };
    const entry: ThreadTurnQueueEntry = {
      ...input,
      id: input.id ?? `thread-turn:${randomUUID()}`,
      createdAt: input.createdAt ?? this.now(),
    };
    if (!this.canStartImmediately({
      backend: entry.backend,
      threadId: entry.threadId,
      model: entry.model,
      bypassWaitingQueue: options?.bypassWaitingQueue,
      ignoreDispatchSuspensionCount: options?.ignoreDispatchSuspensionCount,
    })) {
      options?.onAdmission?.();
      return { status: "busy" };
    }
    const key = this.keyFor(entry);
    const slot = this.tryAcquireConcurrencySlot(entry, key);
    if (!slot.admitted) {
      this.options.providerConcurrency?.cancelWait(entry.id);
      options?.onAdmission?.();
      return { status: "busy" };
    }
    const starting = this.startEntry(entry);
    options?.onAdmission?.();
    try {
      const started = await starting;
      return { status: "started", entry, turnId: started.turnId };
    } catch (error) {
      if (slot.acquired) {
        this.options.providerConcurrency?.releaseSlot(entry.backend, key, "failed");
      }
      if (!isRetryableDispatch(error)) throw error;
      this.options.onDispatchNotSent?.([entry]);
      return { status: "busy" };
    }
  }

  canStartImmediately(params: {
    backend: AppServerBackendKind;
    threadId: ThreadIdentifier;
    model?: string;
    bypassWaitingQueue?: boolean;
    ignoreDispatchSuspensionCount?: number;
  }): boolean {
    const key = this.keyFor(params);
    const suspensions = this.dispatchSuspensions.get(key) ?? 0;
    return (
      !this.admissions.has(key) &&
      suspensions <= (params.ignoreDispatchSuspensionCount ?? 0) &&
      !this.runningEntries.has(key) &&
      !this.heldQueues.has(key) &&
      (params.bypassWaitingQueue === true || !hasWaitingEntry(this.queuedEntries.get(key)?.entries ?? [])) &&
      !(this.options.isThreadActive?.(params) ?? false) &&
      !this.isDispatchHeld({ backend: params.backend, threadId: params.threadId, model: params.model })
    );
  }

  /** A delivery has been claimed and is still awaiting the backend. */
  hasDispatchInFlight(params: { backend: AppServerBackendKind; threadId: ThreadIdentifier }): boolean {
    return this.admissions.has(this.keyFor(params));
  }

  /** The turn currently running through this queue is a `/compact` turn. */
  isRunningCompaction(params: { backend: AppServerBackendKind; threadId: ThreadIdentifier }): boolean {
    return this.runningEntries.get(this.keyFor(params))?.entry.isCompactCommand === true;
  }

  /** Clears the running compaction marker when a compaction turn resumes ordinary work mid-turn. */
  clearRunningCompaction(params: {
    backend: AppServerBackendKind;
    threadId: ThreadIdentifier;
    turnId?: string;
  }): boolean {
    const running = this.runningEntries.get(this.keyFor(params));
    if (!running || running.entry.isCompactCommand !== true) return false;
    if (params.turnId !== undefined && running.turnId !== undefined && running.turnId !== params.turnId) {
      return false;
    }
    running.entry = { ...running.entry, isCompactCommand: false };
    return true;
  }

  /** Dispatch on this thread is temporarily paused across a boundary or handoff. */
  isDispatchSuspended(params: { backend: AppServerBackendKind; threadId: ThreadIdentifier }): boolean {
    return (this.dispatchSuspensions.get(this.keyFor(params)) ?? 0) > 0;
  }

  /** The next dispatchable FIFO entry on this thread is a review Auto-fix turn. */
  hasQueuedReviewAutoFix(params: { backend: AppServerBackendKind; threadId: ThreadIdentifier }): boolean {
    const queue = this.queuedEntries.get(this.keyFor(params))?.entries;
    if (!queue?.length) return false;
    const next = queue.find((entry) => !entry.paused);
    return next !== undefined
      && !next.manualReleaseRequired
      && next.messageOrigin?.reviewAutoFix !== undefined;
  }

  isAdmittedEntry(entryId: string): boolean {
    return this.recentlyAdmittedEntries.has(entryId);
  }

  /** A review fix owns its turn from dispatch through terminal, including against steers. */
  hasActiveReviewAutoFix(
    params: { backend: AppServerBackendKind; threadId: ThreadIdentifier },
    { includePublishingTerminal = true, ignoringTurnId }: { includePublishingTerminal?: boolean; ignoringTurnId?: string } = {},
  ): boolean {
    const key = this.keyFor(params);
    const admission = this.admissions.get(key);
    const running = this.runningEntries.get(key);
    // Stack settlement can act on the outcome during terminal publication.
    // The queue still owns the turn through its lifecycle callbacks.
    return (admission?.phase !== "idle" && admission?.kind === "review-auto-fix"
      && (includePublishingTerminal || admission.phase === "starting" || (!admission.terminal && !admission.idleRelease)))
      || (running?.entry.messageOrigin?.reviewAutoFix !== undefined
        && (ignoringTurnId === undefined || running.turnId !== ignoringTurnId)
        && (includePublishingTerminal || !running.publishingTerminal));
  }

  /**
   * Puts back the continuations of turns a quiet restart stopped, at
   * startup and before any window reads the queue, so it emits nothing.
   * Each goes to the top of its thread's FIFO, ahead of anything queued
   * there. An id that is already queued is skipped.
   */
  restoreRestartContinuations(
    entries: ReadonlyArray<Omit<ThreadTurnQueueEntry, "restartContinuation" | "paused" | "pauseRevision">>,
  ): ThreadTurnQueueEntry[] {
    const restored: ThreadTurnQueueEntry[] = [];
    for (const input of [...entries].sort((left, right) => right.createdAt - left.createdAt)) {
      if (this.findQueuedEntry(input.id)) continue;
      const entry: ThreadTurnQueueEntry = { ...input, restartContinuation: true };
      this.fifoFor(this.keyFor(entry)).insert(entry, 0);
      restored.unshift(entry);
    }
    return restored;
  }

  /**
   * Puts back messages that waited in thread queues when a quiet restart
   * stopped the app, at startup and before any window reads the queue, so
   * it emits nothing. Each joins the back of its FIFO in the order given,
   * which is the order they waited, behind the thread's continuation. An id
   * that is already queued is skipped.
   */
  restoreQueued(
    entries: ReadonlyArray<Omit<ThreadTurnQueueEntry, "restartContinuation" | "pauseRevision">>,
  ): ThreadTurnQueueEntry[] {
    const restored: ThreadTurnQueueEntry[] = [];
    for (const input of entries) {
      if (this.findQueuedEntry(input.id)) continue;
      const entry: ThreadTurnQueueEntry = input.paused
        ? { ...input, paused: true, pauseRevision: 1 }
        : input;
      this.fifoFor(this.keyFor(entry)).insert(entry);
      restored.push(entry);
    }
    return restored;
  }

  /** Recheck every FIFO, after a gate outside the queue opens. */
  drainAll(): void {
    for (const key of this.queuedEntries.keys()) this.scheduleDrain(key);
  }

  /** Latch waiting work before a quota deadline can release the provider gate. */
  async holdBackendForQuota(backend: AppServerBackendKind): Promise<void> {
    const publications: Promise<void>[] = [];
    for (const [key, fifo] of this.queuedEntries) {
      if (fifo.entries[0]?.backend !== backend) continue;
      publications.push(this.holdQueue(key, QUOTA_HOLD_REASON, { keepHeld: true, skipPaused: true }));
    }
    await Promise.all(publications);
  }

  getQueuedEntries(params: {
    backend: AppServerBackendKind;
    threadId: ThreadIdentifier;
  }): ThreadTurnQueueEntry[] {
    const entries = this.queuedEntries.get(this.keyFor(params))?.entries ?? [];
    const scheduler = this.options.providerConcurrency;
    if (!scheduler) return entries.slice();
    return entries.map((entry) => {
      const waitState = scheduler.waitStateForEntry(entry.id);
      if (!waitState && entry.concurrencyWait === undefined) return entry;
      if (!waitState) {
        const { concurrencyWait: _dropped, ...rest } = entry;
        return rest;
      }
      return { ...entry, concurrencyWait: waitState };
    });
  }

  /** A monitor that needs a new reservation must start a delivery of its own. */
  private firstDeliverySize(queue: readonly ThreadTurnQueueEntry[], index: number): number {
    const window = queue.slice(index, index + COMBINED_DELIVERY_MAX_MESSAGES);
    const plannedSize = planQueuedDeliveries(window, { maxGroups: 1 })[0]?.entryIds.length ?? 1;
    const needsSlot = this.options.needsFreshDispatchSlot;
    if (needsSlot && plannedSize > 1) {
      for (let i = 0; i < plannedSize; i++) {
        if (needsSlot(window[i]!)) return Math.max(1, i);
      }
    }
    return plannedSize;
  }

  /** Project the same first delivery as startNext. All sender rows share
   * its gates, even when an operator task separates two agent messages. */
  private queueBlockers(queue: readonly ThreadTurnQueueEntry[]) {
    const first = nextWaitingIndex(queue);
    const head = queue[first];
    const gate = (): QueueReceipt["queueBlocker"] => {
      if (!head) return undefined;
      if (head.manualReleaseRequired) return "held";
      if (this.hasActiveReviewAutoFix(head)) return "review_auto_fix";
      if (this.isDispatchSuspended(head) || this.isDispatchHeld(head)) return "dispatch_suspended";
      if (this.hasDispatchInFlight(head)) return "dispatch_in_flight";
      const scheduler = this.options.providerConcurrency;
      if (scheduler ? scheduler.waitStateForEntry(head.id) : head.concurrencyWait) return "provider_capacity";
      if ((this.runningEntries.has(this.keyFor(head)) || this.options.hasActiveTurn?.(head))
        && !(head.delivery === "queued-steer" && this.options.canSteerThread?.(head))) return "active_turn";
      return undefined;
    };
    const blocker = gate();
    const count = head ? this.firstDeliverySize(queue, first) : 0;
    return (entry: ThreadTurnQueueEntry, index: number): QueueReceipt["queueBlocker"] => {
      if (entry.paused) return "paused";
      if (entry.manualReleaseRequired) return "held";
      if (index >= first + count && (!blocker || blocker === "active_turn" || blocker === "provider_capacity")) {
        return "earlier_turn";
      }
      return blocker;
    };
  }

  queueReceipt(entry: ThreadTurnQueueEntry, admittedPosition?: number): QueueReceipt {
    const fifo = this.queuedEntries.get(this.keyFor(entry));
    if (!fifo) return { queueEntryId: entry.id };
    const queue = fifo.entries;
    const index = admittedPosition && queue[admittedPosition - 1]?.id === entry.id
      ? admittedPosition - 1
      : queue.findIndex(row => row.id === entry.id);
    const current = queue[index];
    if (!current) return { queueEntryId: entry.id };
    const queueBlocker = this.queueBlockers(queue)(current, index);
    const skipped = skipsComposerPosition(current) ? 0 : fifo.skippedBefore(index);
    return {
      queueEntryId: entry.id, position: index + 1,
      ...(skipped ? { sendPosition: index + 1 - skipped } : {}),
      ...(queueBlocker ? { queueBlocker } : {}),
    };
  }

  /** Only individual agent reports are visible. Other rows still occupy
   * positions and fence the selection, including operator-paused work. */
  *inboundAgentMessages(target: Pick<ThreadTurnQueueEntry, "backend" | "threadId">) {
    const key = this.keyFor(target);
    const queue = this.queuedEntries.get(key)?.entries ?? [];
    const blockerFor = this.queueBlockers(queue);
    const firstSize = queue.length ? this.firstDeliverySize(queue, 0) : 0;
    let barrier: string | undefined;
    let skipped = 0;
    for (const [index, entry] of queue.entries()) {
      if (skipsComposerPosition(entry)) skipped++;
      const origin = entry.messageOrigin;
      if (origin?.kind !== "agent" || !origin.sourceThread || entry.operatorEdited || origin.operatorApproved
        || entry.agentMessages || entry.agentMessageOrigins || origin.deliveredMessages || origin.threadTodo
        || origin.reviewAutoFix || origin.prAutomation || origin.messaging || entry.reviewFix || entry.projectHold
        || entry.restartContinuation || entry.automationRunId || origin.dependencyId || origin.systemReason
        || origin.causalMessagingSource || origin.causalMessagingAmbiguous || this.dispatchGuards.has(entry.id)) {
        barrier ??= "protected_entry";
        continue;
      }
      const queueBlocker = blockerFor(entry, index);
      barrier ??= queueBlocker
        ?? (index >= firstSize ? "earlier_turn" : undefined)
        ?? (!isCombinableEntry(entry) || TURN_SETTING_FIELDS.some(field => entry[field] !== undefined)
          ? "separate_turn" : undefined)
        ?? (this.closed || this.options.isAdmissionHeld?.() || this.isQuotaHeld(entry)
          || !this.options.canSteerThread?.(entry) ? "dispatch_unavailable" : undefined);
      yield {
        entry, sender: origin.sourceThread, position: index + 1,
        ...(skipped && !entry.paused ? { sendPosition: index + 1 - skipped } : {}),
        ...(queueBlocker ? { queueBlocker } : {}),
        ...(barrier ? { blockedBy: barrier } : {}),
      };
    }
  }

  /** The tool result itself delivers the selection. Revalidate the live head,
   * retire any checkpoint, then claim every member before an observer runs. */
  async handleInboundAgentMessages(
    target: { backend: AppServerBackendKind; threadId: string; turnId: string },
    action: "accept" | "dismiss",
    ids: ReadonlySet<string>,
    retireCheckpoint: (ids: readonly string[]) => void,
  ): Promise<boolean> {
    const key = this.keyFor(target);
    const fifo = this.queuedEntries.get(key);
    if (!fifo || !ids.size || ids.size > COMBINED_DELIVERY_MAX_MESSAGES) return false;
    const selected: ThreadTurnQueueEntry[] = [];
    const positions: number[] = [];
    for (const { entry, position, blockedBy } of this.inboundAgentMessages(target)) {
      if (blockedBy) break;
      if (ids.has(entry.id)) {
        selected.push(entry);
        positions.push(position - 1);
      }
    }
    if (selected.length !== ids.size) return false;
    retireCheckpoint(selected.map(entry => entry.id));
    const resume = this.suspendDispatch(target);
    try {
      for (const index of positions.reverse()) fifo.remove(index, 1);
      if (!fifo.entries.length) this.queuedEntries.delete(key);
      for (const entry of selected) {
        this.heldAdmissionReasons.delete(entry.id);
        if (action === "accept") this.rememberAdmittedEntry({ entryId: entry.id, turnId: target.turnId });
        this.options.providerConcurrency?.cancelWait(entry.id);
      }
      // A publication error after retirement must not suppress the tool
      // result. The recipient would lose the only copy of accepted input.
      await this.emitForMembers(selected, entry => action === "accept"
        ? { type: "started", entry, turnId: target.turnId }
        : { type: "cancelled", entry, reason: "Already handled by the receiving thread." }).catch(() => undefined);
      return true;
    } finally {
      resume();
    }
  }

  /** Recovery is keyed by the sending thread, never its transient turn or tool call. */
  pendingAgentMessages(
    target: Pick<ThreadTurnQueueEntry, "backend" | "threadId">,
    sender: NonNullable<AppServerThreadMessageOrigin["sourceThread"]>,
  ) {
    const queue = this.queuedEntries.get(this.keyFor(target))?.entries ?? [];
    const blockerFor = this.queueBlockers(queue);
    let skipped = 0;
    return queue.flatMap((entry, index) => {
      if (skipsComposerPosition(entry)) skipped++;
      if (entry.messageOrigin?.kind !== "agent" || !sentBy(entry.messageOrigin.sourceThread, sender)
        || entry.messageOrigin.operatorApproved || entry.operatorEdited || entry.agentMessageOrigins || entry.agentMessages) return [];
      const queueBlocker = blockerFor(entry, index);
      return [{
        entry, position: index + 1,
        ...(skipped && !entry.paused ? { sendPosition: index + 1 - skipped } : {}),
        ...(queueBlocker ? { queueBlocker } : {}),
      }];
    });
  }

  locateQueuedEntry(entryId: string) {
    const current = this.findQueuedEntry(entryId)?.entry;
    if (current) return { thread: { backend: current.backend, threadId: current.threadId } };
    const admitted = this.recentlyAdmittedEntries.get(entryId);
    return admitted && { admitted: admitted.turnId ? { turnId: admitted.turnId } : {} };
  }

  hasQueuedEntry(params: { backend: AppServerBackendKind; threadId: ThreadIdentifier; queueEntryId: string }): boolean {
    return this.queuedEntries.get(this.keyFor(params))?.has(params.queueEntryId) ?? false;
  }

  hasWaitingEntries(params: { backend: AppServerBackendKind; threadId: ThreadIdentifier }): boolean {
    return hasWaitingEntry(this.queuedEntries.get(this.keyFor(params))?.entries ?? []);
  }

  /** Synchronous projection reads borrow entries without cloning the complete FIFO. */
  *iterateQueuedEntries(params: {
    backend: AppServerBackendKind;
    threadId: ThreadIdentifier;
  }): IterableIterator<ThreadTurnQueueEntry> {
    yield* this.queuedEntries.get(this.keyFor(params))?.entries ?? [];
  }

  getAllQueuedEntries(): ThreadTurnQueueEntry[] {
    return [...this.queuedEntries.values()].flatMap((fifo) => fifo.entries);
  }

  /**
   * Retroactively marks a waiting queued or held entry as `reviewFix: true`
   * and isolates it as a `new_turn` so it cannot steer or combine with
   * untainted neighbors when dispatched.
   */
  markEntryReviewFix(entryId: string): boolean {
    for (const fifo of this.queuedEntries.values()) {
      const entry = fifo.entries.find((candidate) => candidate.id === entryId);
      if (!entry) continue;
      entry.reviewFix = true;
      delete entry.delivery;
      return true;
    }
    return false;
  }

  hasDispatchInProgress(): boolean {
    return this.admissions.size > 0 || this.steerPreflights.size > 0 || this.runningEntries.size > 0;
  }

  cancelEntry(entryId: string, reason?: string, options?: { retainQueueHold?: boolean; replacementId?: string }): ThreadTurnQueueEntry | undefined {
    for (const [key, fifo] of this.queuedEntries) {
      if (!fifo.has(entryId)) continue;
      const queue = fifo.entries;
      const index = queue.findIndex((entry) => entry.id === entryId);
      if (index === -1) continue;
      const wasNextWaiting = nextWaitingIndex(queue) === index;
      const hadQueueHold = this.heldQueues.has(key);
      const [entry] = fifo.remove(index, 1);
      this.heldAdmissionReasons.delete(entryId);
      if (options?.replacementId) this.options.providerConcurrency?.replaceWait(entryId, options.replacementId);
      else this.options.providerConcurrency?.cancelWait(entryId);
      if (queue.length === 0) this.queuedEntries.delete(key);
      if (!options?.retainQueueHold) this.dropSpentHold(key);
      const droppedHold = hadQueueHold && !this.heldQueues.has(key);
      if (entry) {
        void this.emit({ type: "cancelled", entry, reason });
        if (entry.messageOrigin?.reviewAutoFix !== undefined) {
          this.notifyDispatchAvailable({ backend: entry.backend, threadId: entry.threadId });
        }
      }
      if ((wasNextWaiting || droppedHold) && hasWaitingEntry(queue) && !this.dispatchSuspensions.has(key)) {
        this.scheduleDrain(key);
      }
      return entry;
    }
    return undefined;
  }

  /**
   * Moves a waiting entry in front of `beforeEntryId`, or to the end of its
   * FIFO when that is omitted. A held entry stays where it is, and nothing
   * moves in front of one: a hold waits on the operator's Retry. Dispatch is
   * suspended for the move, so the head cannot start between the lookup and
   * the splice; the drain that ends the suspension starts the new head.
   */
  async moveEntry(
    entryId: string,
    beforeEntryId?: string,
    assertCurrent?: ThreadTurnQueueEditGuard,
  ): Promise<ThreadTurnQueueMoveResult> {
    const found = this.findQueuedEntry(entryId);
    if (!found) return { disposition: "not_found", entryId };
    const { backend, threadId } = found.entry;
    return await this.withDispatchSuspended(found.entry, () => {
      // Not queueFor: the FIFO can have drained while the move waited, and
      // a lookup must not leave an empty one behind.
      const queue = this.queuedEntries.get(found.key)?.entries ?? [];
      const result = (
        disposition: ThreadTurnQueueMoveResult["disposition"],
      ): ThreadTurnQueueMoveResult => ({
        disposition,
        entryId,
        entryIds: queue.map((entry) => entry.id),
        backend,
        threadId,
      });
      // The suspension waited for earlier edits; any of them can have
      // started, cancelled or moved this entry.
      const from = queue.findIndex((entry) => entry.id === entryId);
      const entry = queue[from];
      if (!entry) return { disposition: "not_found", entryId };
      assertCurrent?.(entry);
      // A restart continuation stays on top until it starts: the restart
      // gate holds everything behind it, so nothing may pass it.
      if (entry.manualReleaseRequired || entry.restartContinuation) return result("held");
      if (beforeEntryId === entryId) return result("unchanged");
      const anchor = beforeEntryId === undefined
        ? queue.length
        : queue.findIndex((candidate) => candidate.id === beforeEntryId);
      if (anchor < 0) return result("anchor_not_found");
      const passed = anchor > from
        ? queue.slice(from + 1, anchor)
        : queue.slice(anchor, from);
      if (passed.some((candidate) => candidate.manualReleaseRequired || candidate.restartContinuation)) {
        return result("held");
      }
      const to = anchor > from ? anchor - 1 : anchor;
      if (to === from) return result("unchanged");
      queue.splice(from, 1);
      queue.splice(to, 0, entry);
      return result("moved");
    });
  }

  /**
   * Pauses or resumes a waiting entry. A paused entry keeps its place and
   * dispatch passes over it; resuming it lets the drain that ends this
   * suspension start it when nothing is ahead of it. A held entry waits on
   * Retry and does not pause, though a paused entry that a hold reached can
   * still resume.
   */
  async setEntryPaused(
    entryId: string,
    paused: boolean,
    checkRelease?: (entry: ThreadTurnQueueEntry) => string | undefined,
    assertCurrent?: ThreadTurnQueueEditGuard,
  ): Promise<ThreadTurnQueuePauseResult> {
    const found = this.findQueuedEntry(entryId);
    if (!found) return { disposition: "not_found", entryId };
    return await this.withDispatchSuspended(found.entry, () => {
      // The suspension waited for earlier edits; any of them can have
      // started or cancelled this entry.
      const fifo = this.queuedEntries.get(found.key);
      if (!fifo) return { disposition: "not_found", entryId };
      const queue = fifo.entries;
      const index = queue.findIndex((entry) => entry.id === entryId);
      const entry = queue[index];
      if (!entry) return { disposition: "not_found", entryId };
      assertCurrent?.(entry);
      if (Boolean(entry.paused) === paused) {
        return { disposition: "unchanged", entryId, entry };
      }
      if (paused && entry.manualReleaseRequired) {
        return { disposition: "held", entryId, entry };
      }
      const refusal = !paused ? checkRelease?.(entry) : undefined;
      if (refusal !== undefined) {
        this.cancelEntry(entryId, refusal);
        throw new ThreadTurnQueueDispatchRefused(refusal);
      }
      const { paused: _previous, concurrencyWait: _wait, ...rest } = entry;
      const pauseRevision = (entry.pauseRevision ?? 0) + 1;
      if (paused) {
        this.options.providerConcurrency?.cancelWait(entryId);
      }
      // Resuming a project-held wake-up is the operator sending it, so it
      // stops reading as held.
      const { projectHold: _projectHold, holdReason: _holdReason, ...released } = rest;
      // A held FIFO still holds it. A project hold put it there without
      // the queue's hold, which it takes up now.
      const updated: ThreadTurnQueueEntry = paused
        ? { ...rest, paused: true, pauseRevision }
        : entry.projectHold
          ? this.heldByQueue(found.key, { ...released, pauseRevision })
          : { ...rest, pauseRevision };
      const next = this.holdForQuota(found.key, updated);
      fifo.updatePause(index, next);
      return { disposition: "updated", entryId, entry: next };
    });
  }

  cancelEntryWithDisposition(
    entryId: string,
    reason?: string,
  ): ThreadTurnQueueCancellationResult {
    const cancelled = this.cancelEntry(entryId, reason);
    if (cancelled) {
      return {
        disposition: "cancelled",
        entry: cancelled,
      };
    }
    const admitted = this.recentlyAdmittedEntries.get(entryId);
    if (admitted) {
      return {
        disposition: "already_admitted",
        entryId: admitted.entryId,
        ...(admitted.turnId ? { turnId: admitted.turnId } : {}),
      };
    }
    return { disposition: "not_found" };
  }

  updateQueuedEntryInput(
    entryId: string,
    input: AppServerTurnInputItem[],
    sourceTurn?: Pick<NonNullable<AppServerThreadMessageOrigin["sourceThread"]>, "turnId" | "rootTurnId">,
  ): ThreadTurnQueueEntry | undefined {
    for (const { entries: queue } of this.queuedEntries.values()) {
      const index = queue.findIndex((entry) => entry.id === entryId);
      if (index === -1) continue;
      const current = queue[index];
      if (!current) return undefined;
      // The title named the input being replaced.
      const { title: _staleTitle, verifiedAttachments: _staleFiles, ...rest } = current;
      const updated = {
        ...rest,
        input,
        ...(sourceTurn && current.messageOrigin?.sourceThread ? {
          messageOrigin: {
            ...current.messageOrigin,
            sourceThread: {
              ...current.messageOrigin.sourceThread,
              turnId: sourceTurn.turnId,
              rootTurnId: sourceTurn.rootTurnId,
            },
          },
        } : {}),
        ...(!sourceTurn && current.messageOrigin?.kind === "agent" ? { operatorEdited: true as const } : {}),
        // An operator edit replaces the complete batch. Do not subsequently
        // rebuild it from stale per-sender input when another message arrives.
        ...(current.agentMessages ? { agentMessages: undefined } : {}),
      };
      queue[index] = updated;
      return updated;
    }
    return undefined;
  }

  async replaceQueuedAgentInput(
    entryId: string,
    input: AppServerTurnInputItem[],
    sender: NonNullable<AppServerThreadMessageOrigin["sourceThread"]>,
    origin?: AppServerThreadMessageOrigin,
    beforeRetire?: (replacement: ThreadTurnQueueEntry) => void,
    verifiedAttachments?: ThreadTurnQueueEntry["verifiedAttachments"],
  ): Promise<ThreadTurnQueueEntry | undefined> {
    const found = this.findQueuedEntry(entryId);
    if (!found) return undefined;
    return await this.withDispatchSuspended(found.entry, async () => {
      this.assertAdmission();
      const current = this.findQueuedEntry(entryId);
      // A batch restored from an older build's restart save (#2530) reads
      // and dispatches as it was, but no sender edits it: its id covers
      // other senders' input (#3568).
      if (!current || this.closed || current.entry.agentMessageOrigins || current.entry.agentMessages
        || current.entry.operatorEdited) return undefined;
      const entry = current.entry;
      if (entry.messageOrigin?.kind !== "agent" || !sentBy(entry.messageOrigin.sourceThread, sender)) return undefined;
      // The operator approved the text they saw. A replacement can neither
      // take that approval nor add it.
      if (Boolean(origin?.operatorApproved) !== Boolean(entry.messageOrigin.operatorApproved)) return undefined;
      if (origin && (origin.kind !== "agent" || !sentBy(origin.sourceThread, sender))) return undefined;
      const { id: _oldId, createdAt: _oldCreatedAt, title: _staleTitle, ...rest } = entry;
      const replacement = {
        ...rest,
        id: `thread-turn:${randomUUID()}`,
        createdAt: this.now(),
        input: structuredClone(input),
        verifiedAttachments,
        messageOrigin: structuredClone(origin ?? entry.messageOrigin),
      };
      // Transfer an existing checkpoint before retiring its identity. A
      // storage failure leaves the original waiting and retryable.
      beforeRetire?.(replacement);
      // Retire the immutable acceptance before admitting changed input. Keep
      // the FIFO's independent holds through this synchronous empty boundary.
      // Cancellation observers may synchronously retire earlier rows. Count
      // surviving predecessors so later work cannot jump the replacement.
      const before = this.queuedEntries.get(current.key)!.entries.slice(0, current.position - 1);
      try {
        this.cancelEntry(entry.id, "Replaced before dispatch", { retainQueueHold: true, replacementId: replacement.id });
        if (this.closed) { this.dropSpentHold(current.key); return undefined; }
        const fifo = this.queuedEntries.get(current.key);
        const queueIndex = before.filter(row => fifo?.has(row.id)).length;
        const result = await this.submit(replacement, { queueIndex });
        return result.entry;
      } finally {
        // A synchronous shutdown can interrupt the handoff between IDs.
        if (!this.queuedEntries.get(current.key)?.has(replacement.id)) {
          this.options.providerConcurrency?.cancelWait(replacement.id);
        }
      }
    });
  }

  /** Sets a still-queued entry's display title. Undefined once it has left. */
  setQueuedEntryTitle(
    entryId: string,
    title: string,
  ): ThreadTurnQueueEntry | undefined {
    for (const { entries: queue } of this.queuedEntries.values()) {
      const index = queue.findIndex((entry) => entry.id === entryId);
      if (index === -1) continue;
      const current = queue[index];
      if (!current) return undefined;
      // Display metadata does not replace the entry's lifecycle identity.
      // Pending hold/release events still belong to this same queued input.
      current.title = title;
      return current;
    }
    return undefined;
  }

  /**
   * Drops a thread's hold reasons that pass `shouldRelease`, and drains the
   * queue once the thread is idle. Other reasons keep holding: an entry held
   * for a dropped reason takes the reason of the nearest entry ahead that is
   * still held, and is released when none is. Returns whether a reason was
   * dropped.
   */
  async releaseHold(
    params: { backend: AppServerBackendKind; threadId: string },
    shouldRelease: (reason: string) => boolean,
  ): Promise<boolean> {
    const key = this.keyFor(params);
    const hold = this.heldQueues.get(key);
    if (!hold?.reasons.some(shouldRelease)) return false;
    // Publication can await a newer failure's held events. Keep pending
    // drains out until that publication finishes covering the live FIFO.
    // Do not serialize lifecycle callbacks: they may release another cause.
    this.dispatchSuspensions.set(key, (this.dispatchSuspensions.get(key) ?? 0) + 1);
    try {
      const queue = this.queuedEntries.get(key)?.entries ?? [];
      const kept = new Set<string>();
      const updatedEntries: ThreadTurnQueueEntry[] = [];
      let ahead: string | undefined;
      for (let index = 0; index < queue.length; index += 1) {
        const current = queue[index];
        if (!current?.manualReleaseRequired) continue;
        if (current.holdReason !== undefined && !shouldRelease(current.holdReason)) {
          ahead = current.holdReason;
          kept.add(ahead);
          continue;
        }
        const quotaHeld = this.isQuotaHeld(current);
        const inherit = ahead && (ahead !== QUOTA_HOLD_REASON || current.backend !== "acp:antigravity" || quotaHeld);
        const updated: ThreadTurnQueueEntry = inherit
          ? { ...current, holdReason: ahead }
          : { ...current, manualReleaseRequired: undefined, holdReason: undefined };
        const next = quotaHeld && !updated.paused ? quotaHeldEntry(updated) : updated;
        if (next.holdReason === QUOTA_HOLD_REASON) kept.add(QUOTA_HOLD_REASON);
        queue[index] = next;
        updatedEntries.push(next);
      }
      // Commit this release before publication can admit another independent
      // hold. Its new reasons and entries must not be replaced by this snapshot.
      // A reason no held entry carries any more has nothing left to hold.
      const reasons = hold.reasons.filter((reason) => kept.has(reason));
      if (kept.has(QUOTA_HOLD_REASON) && !reasons.includes(QUOTA_HOLD_REASON)) reasons.push(QUOTA_HOLD_REASON);
      if (reasons.length > 0) this.heldQueues.set(key, { ...hold, reasons });
      else this.heldQueues.delete(key);
      for (const released of updatedEntries) {
        const live = this.queuedEntries.get(key)?.entries;
        const index = live?.findIndex(entry => entry.id === released.id) ?? -1;
        const entry = live?.[index];
        // A title or input refresh keeps this release's transition. A newer
        // hold/release or cancellation owns any different live hold state.
        if (!entry || entry.manualReleaseRequired !== released.manualReleaseRequired
          || entry.holdReason !== released.holdReason) continue;
        await this.emit(entry.manualReleaseRequired && entry.holdReason !== undefined
          ? { type: "held", entry, position: index + 1, reason: entry.holdReason }
          : { type: "queued", entry, position: index + 1 });
      }
      return true;
    } finally {
      const remaining = (this.dispatchSuspensions.get(key) ?? 1) - 1;
      if (remaining) this.dispatchSuspensions.set(key, remaining);
      else {
        this.dispatchSuspensions.delete(key);
        this.notifyDispatchAvailable({ backend: params.backend, threadId: params.threadId });
        if (!this.dispatchSuspensions.has(key)) this.scheduleDrain(key);
      }
    }
  }

  async releaseEntryWithDisposition(
    entryId: string,
    expected?: Omit<ThreadTurnQueueEntry, "id" | "createdAt" | "delivery">,
    assertCurrent?: ThreadTurnQueueEditGuard,
  ): Promise<ThreadTurnQueueReleaseResult> {
    const found = this.findQueuedEntry(entryId);
    if (!found) {
      return { disposition: "not_found", entryId };
    }
    // A retry releases the original delivery; it does not choose a new one
    // or re-admit the row under its current (possibly changed) hold cause.
    if (expected && !sameAcceptance(found.entry, {
      ...expected, id: entryId, createdAt: 0, delivery: found.entry.delivery,
    })) {
      throw new Error(`Queued turn id ${entryId} was reused with different input or ownership`);
    }
    // Retry answers the entry dispatch would start, which can sit behind
    // paused ones.
    const queue = this.fifoFor(found.key).entries;
    if (queue[nextWaitingIndex(queue)]?.id !== entryId) {
      return { disposition: "not_head", entryId };
    }
    // An entry an unlock already released is not held, though entries
    // behind it may be, and its Retry must not release theirs.
    if (!this.heldQueues.has(found.key) || !found.entry.manualReleaseRequired) {
      if (this.options.providerConcurrency?.waitStateForEntry(entryId)) {
        // startNow claims the waiting slot synchronously, before its first await.
        assertCurrent?.(found.entry);
        return await this.startNow(entryId);
      }
      return { disposition: "not_held", entryId };
    }
    const steer = found.entry.delivery === "queued-steer"
      && !this.hasActiveReviewAutoFix(found.entry)
      && this.options.canSteerThread?.(found.entry);
    if (
      this.closed
      || this.isDispatchHeld(found.entry)
      || this.admissions.has(found.key)
      || this.dispatchSuspensions.has(found.key)
      || (!steer && (this.runningEntries.has(found.key)
        || (this.options.isThreadActive?.(found.entry) ?? false)))
    ) {
      return { disposition: "busy", entryId };
    }

    const released = await this.withDispatchSuspended(found.entry, async () => {
      // A local edit can replace the row while this release waits for the FIFO.
      const entries = this.queuedEntries.get(found.key)?.entries ?? [];
      const head = entries[nextWaitingIndex(entries)];
      if (head?.id !== entryId || !head.manualReleaseRequired || !this.heldQueues.has(found.key)) return false;
      assertCurrent?.(head);
      await this.clearQueueHold(found.key, head);
      return true;
    });
    if (!released) return { disposition: "busy", entryId };
    const result = await this.startNext(found.key);
    if (result === "started") {
      const admitted = this.recentlyAdmittedEntries.get(entryId);
      if (admitted?.turnId) {
        return {
          disposition: "started",
          entryId,
          turnId: admitted.turnId,
        };
      }
    }
    if (result === "blocked") {
      return {
        disposition: "blocked",
        entryId,
        error:
          this.lastHoldError(found.key)
          ?? new Error("The queued turn could not be started."),
      };
    }
    return { disposition: "busy", entryId };
  }

  /**
   * Explicit operator "Start now" override for an entry held by a per-provider
   * concurrency cap. Bypasses the cap for this entry and starts it immediately.
   */
  async startNow(entryId: string): Promise<ThreadTurnQueueReleaseResult> {
    const found = this.findQueuedEntry(entryId);
    if (!found) {
      return { disposition: "not_found", entryId };
    }
    const scheduler = this.options.providerConcurrency;
    const waitState = scheduler?.waitStateForEntry(entryId);
    if (!scheduler || !waitState) {
      return { disposition: "not_held", entryId };
    }
    const queue = this.fifoFor(found.key).entries;
    if (queue[nextWaitingIndex(queue)]?.id !== entryId) {
      return { disposition: "not_head", entryId };
    }
    if (
      this.closed
      || found.entry.manualReleaseRequired
      || this.isQuotaHeld(found.entry)
      || this.hasActiveReviewAutoFix(found.entry)
      || this.isDispatchHeld(found.entry)
      || this.admissions.has(found.key)
      || this.dispatchSuspensions.has(found.key)
      || this.runningEntries.has(found.key)
      || (this.options.isThreadActive?.(found.entry) ?? false)
    ) {
      return { disposition: "busy", entryId };
    }
    const admittedEntry = scheduler.startNow(entryId);
    if (!admittedEntry) {
      return { disposition: "not_held", entryId };
    }
    this.preAdmittedSlots.set(found.key, {
      backend: found.entry.backend,
      threadId: found.entry.threadId,
    });
    const result = await this.startNext(found.key);
    if (result === "started") {
      const admitted = this.recentlyAdmittedEntries.get(entryId);
      if (admitted?.turnId) {
        return {
          disposition: "started",
          entryId,
          turnId: admitted.turnId,
        };
      }
    }
    if (result === "blocked") {
      return {
        disposition: "blocked",
        entryId,
        error:
          this.lastHoldError(found.key)
          ?? new Error("The queued turn could not be started."),
      };
    }
    return { disposition: "busy", entryId };
  }

  /**
   * Schedule a drain for a thread that was just pre-admitted a concurrency slot
   * by `ProviderConcurrencyScheduler`. If the drain cannot start a turn, the
   * pre-admitted slot is automatically released so it never leaks.
   */
  drainAdmittedSlot(params: {
    backend: AppServerBackendKind;
    threadId: ThreadIdentifier;
  }): void {
    const key = this.keyFor(params);
    if (this.closed) {
      this.releasePreAdmittedSlot(key, params);
      return;
    }
    this.preAdmittedSlots.set(key, params);
    this.scheduleDrain(key);
  }

  private releasePreAdmittedSlot(
    key: string,
    info: { backend: AppServerBackendKind; threadId: ThreadIdentifier },
  ): void {
    if (
      this.runningEntries.has(key)
      || this.admissions.has(key)
      || (this.options.hasActiveTurn?.(info) ?? false)
    ) {
      return;
    }
    this.options.providerConcurrency?.releaseSlot(info.backend, key, "cancelled");
  }

  /** Recheck the FIFO after external occupancy changes, preserving running entries and error holds. */
  scheduleThreadDrain(params: {
    backend: AppServerBackendKind;
    threadId: ThreadIdentifier;
  }): void {
    const key = this.keyFor(params);
    const admission = this.admissions.get(key);
    // The entire FIFO may be claimed. Coalesce external wakes on this attempt
    // until we know whether its members need restoring.
    if (admission?.phase === "starting" && admission.kind === "steer") {
      this.pendingSteerDrains.add(admission.attempt);
      return;
    }
    if (this.queuedEntries.get(key)?.entries.length) this.scheduleDrain(key);
  }

  async releaseThread(params: ThreadTurnQueueReleaseParams): Promise<void> {
    const key = this.keyFor(params);
    // Only processed outcomes prove a turn has ended. An admission or
    // an unidentified idle release says nothing about its final outcome.
    if (params.turnId !== undefined
      && this.recentlyProcessedTerminals.has(JSON.stringify([key, params.turnId]))) return;
    const admission = this.admissions.get(key);
    // Buffer identified outcomes through the started callback as well as the
    // backend handoff, and buffer unidentified idle releases once acknowledged
    // so terminal publication never races ahead of started publication.
    if (admission && admission.phase !== "idle" && admission.kind !== "steer") {
      if (params.turnId !== undefined) {
        this.applyAdmission(key, {
          type: "terminal",
          terminal: { turnId: params.turnId, status: params.status, errorMessage: params.errorMessage, timedQuotaHold: params.timedQuotaHold },
        });
        return;
      }
      if (admission.phase === "acknowledged") {
        this.applyAdmission(key, {
          type: "idle_release",
          release: { status: params.status, errorMessage: params.errorMessage, timedQuotaHold: params.timedQuotaHold },
        });
        return;
      }
    }
    const running = this.runningEntries.get(key);
    if (params.turnId !== undefined && running?.turnId !== undefined
      && running.turnId !== params.turnId) return;
    if (this.settlingKeys.has(key)) {
      if (params.turnId === undefined) {
        this.pendingReleaseKeys.add(key);
      } else if (running?.publishingTerminal && (running.turnId === undefined || running.turnId === params.turnId)) {
        // An authoritative identified terminal arrived while an earlier
        // unidentified idle release is still settling this same turn. Record it
        // so duplicates are suppressed and turn/failed still installs its hold
        // before startNext dispatches waiting entries.
        if (params.status !== "idle") {
          this.rememberTerminal(key, params.turnId);
        }
        if (params.status === "turn/failed" && !params.timedQuotaHold) {
          this.pendingFailureHolds.set(key, {
            turnId: params.turnId,
            errorMessage: params.errorMessage,
          });
        }
      }
      return;
    }
    if ((this.releasingCounts.get(key) ?? 0) > 0) {
      // Codex commonly follows a terminal event with a status→idle event.
      // Keep only that no-turn-id release if it lands while we are awaiting a
      // queued start. A rejected start emits its own synthetic terminal event
      // with a turn id; coalescing that would retry forever. Replay the idle
      // release only if the queued start rejects. Replaying it after a
      // successful start would let stale idle state terminate the new turn.
      // However, an identified terminal for a distinct active running turn
      // (started while startNext was awaiting preflight/review or right after
      // admission settled) must settle promptly instead of being dropped.
      if (params.turnId === undefined) {
        this.pendingReleaseKeys.add(key);
        return;
      }
      const matchesActiveRunningTurn =
        running !== undefined
        && !running.publishingTerminal
        && (running.turnId === undefined || running.turnId === params.turnId);
      if (!matchesActiveRunningTurn) {
        return;
      }
    }
    this.releasingCounts.set(key, (this.releasingCounts.get(key) ?? 0) + 1);
    let startResult: StartNextResult = "none";
    try {
      this.settlingKeys.add(key);
      try {
        await this.settleRelease(key, params);
      } finally {
        this.settlingKeys.delete(key);
      }
      startResult = await this.startNext(key);
    } finally {
      const remaining = (this.releasingCounts.get(key) ?? 1) - 1;
      if (remaining > 0) this.releasingCounts.set(key, remaining);
      else this.releasingCounts.delete(key);
      if (startResult === "none") {
        this.notifyDispatchAvailable({ backend: params.backend, threadId: params.threadId });
      }
      if (
        remaining === 0
        && this.pendingReleaseKeys.delete(key)
        && startResult === "blocked"
      ) {
        void this.releaseThread({
          backend: params.backend,
          threadId: params.threadId,
        });
      }
    }
  }

  private async settleRelease(key: string, params: ThreadTurnQueueReleaseParams): Promise<void> {
    if (params.turnId !== undefined && params.status !== "idle") {
      this.rememberTerminal(key, params.turnId);
    }
    const running = this.runningEntries.get(key);
    const released = running &&
      (params.turnId === undefined ||
        running.turnId === undefined ||
        running.turnId === params.turnId);
    try {
      if (released) {
        // Terminal publication can await controls that schedule a drain. Keep
        // this turn's queue ownership until those observers have settled.
        running.publishingTerminal = true;
        await this.emitForMembers(running.members ?? [running.entry], (member) => ({
          type: "terminal",
          entry: member,
          turnId: params.turnId,
          status: params.status,
        }));
      }
    } finally {
      if (released) {
        this.runningEntries.delete(key);
        this.options.providerConcurrency?.releaseSlot(
          params.backend,
          key,
          params.status === "turn/failed"
            ? "failed"
            : params.status === "turn/cancelled"
              ? "cancelled"
              : "completed",
        );
      }
      // Install the failure hold synchronously after retiring ownership,
      // including when terminal publication rejects, before any drain runs.
      const pendingFailure = this.pendingFailureHolds.get(key);
      if (pendingFailure) this.pendingFailureHolds.delete(key);
      if (params.status === "turn/failed" && !params.timedQuotaHold) {
        await this.holdAfterTurnFailure(key, params.errorMessage);
      } else if (pendingFailure) {
        await this.holdAfterTurnFailure(key, pendingFailure.errorMessage);
      }
    }
  }

  private async startNext(key: string, preflight?: {
    entryId: string;
    send?: ThreadTurnQueueSteer;
    steerPrepared?: boolean;
    budgetReviewed?: boolean;
    preAdmitted?: { backend: AppServerBackendKind; threadId: ThreadIdentifier };
  }): Promise<StartNextResult> {
    const claimedPreAdmitted =
      preflight?.preAdmitted ?? this.preAdmittedSlots.get(key);
    if (!preflight?.preAdmitted && claimedPreAdmitted) {
      this.preAdmittedSlots.delete(key);
    }
    let ownsPreAdmitted = claimedPreAdmitted;
    try {
    if (this.closed || this.admissions.has(key) || this.dispatchSuspensions.has(key) || this.steerPreflights.has(key)) return "none";
    const fifo = this.queuedEntries.get(key);
    if (!fifo) return "none";
    const queue = fifo.entries;
    const index = nextWaitingIndex(queue);
    const head = queue[index];
    // A held head waits for its release. Entries ahead of every hold, which
    // an unlock released, still start.
    if (!head || head.manualReleaseRequired) return "none";
    if (this.isQuotaHeld(head)) {
      await this.holdQueue(key, QUOTA_HOLD_REASON, { keepHeld: true, skipPaused: true });
      return "none";
    }
    if (this.hasActiveReviewAutoFix(head)) return "none";
    if (this.isDispatchHeld(head)) return "none";
    const steer = head.delivery === "queued-steer" && this.options.canSteerThread?.(head);
    const currentPreflight = preflight?.entryId === head.id ? preflight : undefined;
    if (steer && this.options.prepareSteer && !currentPreflight?.steerPrepared) {
      // Capability discovery cannot remove the wake from a concurrent
      // checkpoint. Re-read the live FIFO and dispatch gates afterwards.
      this.steerPreflights.add(key);
      let send: ThreadTurnQueueSteer | undefined;
      try {
        send = await this.options.prepareSteer(head);
      } catch (error) {
        if (!this.closed && !this.isDispatchHeld(head) && this.findQueuedEntry(head.id)?.entry === head) {
          const failure = error instanceof Error ? error : new Error(String(error));
          await this.holdQueue(key, failure.message, { keepHeld: true });
          const held = this.findQueuedEntry(head.id)?.entry;
          if (held?.manualReleaseRequired && held.holdReason === failure.message) {
            await this.emit({ type: "blocked", entry: held, error: failure });
          }
          return "blocked";
        }
      } finally {
        this.steerPreflights.delete(key);
      }
      const handoffPreAdmitted = ownsPreAdmitted;
      ownsPreAdmitted = undefined;
      return await this.startNext(key, {
        ...currentPreflight,
        entryId: head.id,
        send,
        steerPrepared: true,
        ...(handoffPreAdmitted ? { preAdmitted: handoffPreAdmitted } : {}),
      });
    }
    const send = steer ? (this.options.prepareSteer ? currentPreflight?.send : this.options.steerTurn) : undefined;
    if (!send && ((steer && this.options.prepareSteer) || this.runningEntries.has(key)
      || (this.options.isThreadActive?.(head) ?? false))) return "none";
    if (!currentPreflight?.budgetReviewed) {
      const review = this.options.reviewQueuedDispatch?.(head);
      if (review) {
        this.steerPreflights.add(key);
        try {
          await review;
        } finally {
          this.steerPreflights.delete(key);
        }
        // The native turn may have changed while the model was answering.
        const handoffPreAdmitted = ownsPreAdmitted;
        ownsPreAdmitted = undefined;
        return await this.startNext(key, {
          entryId: head.id,
          budgetReviewed: true,
          ...(handoffPreAdmitted ? { preAdmitted: handoffPreAdmitted } : {}),
        });
      }
    }
    let acquiredSlot = false;
    if (!send) {
      if (ownsPreAdmitted) {
        if (!this.options.providerConcurrency || this.options.providerConcurrency.isThreadInFlight(head.backend, key)) {
          acquiredSlot = true;
        }
        ownsPreAdmitted = undefined;
      }
      if (!acquiredSlot) {
        const slot = this.tryAcquireConcurrencySlot(head, key);
        if (!slot.admitted) {
          const waitState = slot.waitState;
          const waitChanged =
            waitState !== undefined
            && (head.concurrencyWait?.inFlightCount !== waitState.inFlightCount
              || head.concurrencyWait?.effectiveCap !== waitState.effectiveCap
              || head.concurrencyWait?.position !== waitState.position
              || head.concurrencyWait?.tier !== waitState.tier
              || head.concurrencyWait?.canStartNow !== waitState.canStartNow);
          if (waitChanged) {
            const updatedHead: ThreadTurnQueueEntry = {
              ...head,
              concurrencyWait: waitState,
            };
            queue[index] = updatedHead;
            await this.emit({
              type: "queued",
              entry: updatedHead,
              position: index + 1,
            });
          }
          return "none";
        }
        acquiredSlot = slot.acquired;
      }
    }
    const previousId = queue[index - 1]?.id;
    // The head and the agent messages waiting right behind it that can share
    // its delivery. The head starts its own group: everything before it is
    // paused, and a paused row ends a run.
    const removed = fifo.remove(index, this.firstDeliverySize(queue, index));
    for (const entry of removed) {
      this.options.providerConcurrency?.cancelWait(entry.id);
    }
    const members = removed.flatMap((entry) => {
      const prepared = this.prepareDispatch(entry);
      return typeof prepared === "string" ? [] : [prepared];
    });
    if (queue.length === 0) this.queuedEntries.delete(key);
    this.dropSpentHold(key);
    if (members.length === 0) {
      if (!send && acquiredSlot) {
        this.options.providerConcurrency?.releaseSlot(head.backend, key, "cancelled");
      }
      if (queue.length > 0) this.scheduleDrain(key);
      return "none";
    }
    const next = members[0]!;
    const holdRevision = this.heldQueues.get(key)?.revision;
    let accepted = false;
    try {
      if (send) {
        // Shift and claim synchronously. The backend now owns these immutable
        // entries; anything admitted later goes out in a later delivery.
        const attempt = Symbol("queue admission");
        this.applyAdmission(key, { type: "begin", attempt, kind: "steer" });
        for (const member of members) this.rememberAdmittedEntry({ entryId: member.id });
        let delivered = false;
        try {
          const refreshed = this.prepareDeliveryMembers(members);
          const deliveryMembers = refreshed ? (await refreshed)() : members;
          const result = await send(combineQueuedDelivery(deliveryMembers));
          const admission = this.admissions.get(key);
          if (admission?.phase !== "starting" || admission.attempt !== attempt) return "none";
          if (!result || result === "retry") {
            this.options.onDispatchNotSent?.(members);
            for (const member of members) this.recentlyAdmittedEntries.delete(member.id);
            await this.restoreUnsentMembers(key, members, previousId, holdRevision);
            if (result === "retry") this.scheduleDrain(key);
            return "none";
          }
          this.applyAdmission(key, { type: "acknowledge", attempt, turnId: result.turnId });
          for (const member of members) this.rememberAdmittedEntry({ entryId: member.id, turnId: result.turnId });
          delivered = true;
          accepted = true;
          await this.emitForMembers(deliveryMembers, (member) => ({ type: "started", entry: member, turnId: result.turnId }));
          return "started";
        } finally {
          const requested = this.pendingSteerDrains.delete(attempt);
          this.applyAdmission(key, { type: "settle", attempt });
          if (delivered || requested || !(this.options.isThreadActive?.(next) ?? false)) this.scheduleDrain(key);
        }
      }
      await this.startEntry(next, { deferFailureEvent: true, members });
      return "started";
    } catch (error) {
      // Publication cannot put native-accepted guidance back in the FIFO.
      if (accepted) return "started";
      if (!send && acquiredSlot) {
        this.options.providerConcurrency?.releaseSlot(
          next.backend,
          key,
          error instanceof ThreadTurnQueueDispatchCancelled ? "cancelled" : "failed",
        );
      }
      for (const member of members) this.recentlyAdmittedEntries.delete(member.id);
      if (error instanceof ThreadTurnQueueDispatchCancelled) {
        await this.emitForMembers(members, (entry) => ({ type: "cancelled", entry, reason: error.message }));
        if (this.queuedEntries.get(key)?.entries.length) this.scheduleDrain(key);
        return "none";
      }
      // Restore the original FIFO position before choosing when to retry.
      if (error instanceof ThreadTurnQueueDispatchBusy) {
        this.options.onDispatchNotSent?.(members);
        await this.restoreUnsentMembers(key, members, previousId, holdRevision);
        return "none";
      }
      this.restoreMembers(key, members, previousId);
      if (error instanceof ThreadTurnQueueDispatchDeferred) {
        this.options.onDispatchNotSent?.(members);
        await this.holdQueue(key, QUOTA_HOLD_REASON, { keepHeld: true, skipPaused: true, deferred: new Set(members.map(member => member.id)) });
        return "none";
      }
      const normalized = error instanceof Error ? error : new Error(String(error));
      // It holds the entry it could not start and anything not yet held.
      // Entries behind it keep their own reasons: a lock's refusal must not
      // turn a stale steer's hold into one that unlocking releases.
      // Cover every waiting input before a blocked observer can cancel this
      // row and await a drain, including when that observer rejects.
      await this.holdQueue(key, normalized.message, { keepHeld: true });
      const held = this.findQueuedEntry(members[0]!.id)?.entry;
      // Hold observers can cancel, release or replace this row's review.
      // Their newer publication must not be overwritten by the old refusal.
      if (held?.manualReleaseRequired && held.holdReason === normalized.message) {
        await this.emit({ type: "blocked", entry: held, error: normalized });
      }
      return "blocked";
    }
    } finally {
      if (ownsPreAdmitted) {
        this.releasePreAdmittedSlot(key, ownsPreAdmitted);
      }
    }
  }

  private tryAcquireConcurrencySlot(
    entry: ThreadTurnQueueEntry,
    key: string,
  ):
    | { admitted: true; acquired: boolean }
    | { admitted: false; acquired: false; waitState?: ProviderConcurrencyWaitState } {
    const scheduler = this.options.providerConcurrency;
    if (!scheduler) return { admitted: true, acquired: false };
    if (this.preAdmittedSlots.delete(key) && scheduler.isThreadInFlight(entry.backend, key)) {
      scheduler.cancelWait(entry.id);
      return { admitted: true, acquired: true };
    }
    const result = scheduler.requestSlot({
      id: entry.id,
      provider: entry.backend,
      threadKey: key,
      tier: classifyTurnConcurrencyTier(entry),
    });
    if (result.decision === "admitted") {
      return { admitted: true, acquired: result.acquired };
    }
    return { admitted: false, acquired: false, waitState: result.waitState };
  }

  private isQuotaHeld(entry: ThreadTurnQueueDispatchCandidate): boolean {
    return this.options.isQuotaHeld?.(entry.backend, entry) ?? false;
  }

  private isDispatchHeld(entry: ThreadTurnQueueDispatchCandidate): boolean {
    return Boolean(this.isQuotaHeld(entry) || this.options.isDispatchHeld?.(entry));
  }

  private emitAdmission(entry: ThreadTurnQueueEntry, position: number): Promise<void> {
    return this.emit(entry.holdReason === QUOTA_HOLD_REASON
      ? { type: "held", entry, position, reason: QUOTA_HOLD_REASON }
      : { type: "queued", entry, position });
  }

  private holdForQuota(
    key: string,
    entry: ThreadTurnQueueEntry,
    forced = false,
  ): ThreadTurnQueueEntry {
    if (entry.paused || (!forced && !this.isQuotaHeld(entry))) return entry;
    if (this.holdReasonFor(key) !== QUOTA_HOLD_REASON) this.addHoldReason(key, QUOTA_HOLD_REASON);
    return quotaHeldEntry(entry);
  }

  private prepareDispatch(entry: ThreadTurnQueueEntry): ThreadTurnQueueEntry | string {
    const prepared = this.options.prepareDispatch?.(entry) ?? entry;
    if (typeof prepared !== "string") return prepared;
    this.heldAdmissionReasons.delete(entry.id);
    // The refusal is final even if a lifecycle observer fails.
    void this.emit({ type: "cancelled", entry, reason: prepared }).catch(() => undefined);
    return prepared;
  }

  private scheduleDrain(key: string): void {
    if (this.closed || this.drainTimers.has(key)) return;
    // One event-loop admission window also groups simultaneous local/remote
    // sends before paying for a backend steer.
    const timer = setImmediate(() => {
      this.drainTimers.delete(key);
      void this.startNext(key);
    });
    // Admitted work owns this event-loop turn. An unreferenced immediate can
    // wait for an unrelated timer or I/O event instead of dispatching the head.
    // close() explicitly cancels drains when the owner shuts down.
    this.drainTimers.set(key, timer);
  }

  /** Puts a delivery's members back where they were, in their order. */
  private async restoreUnsentMembers(
    key: string, members: readonly ThreadTurnQueueEntry[], previousId: string | undefined, holdRevision: number | undefined,
  ): Promise<void> {
    this.restoreMembers(key, members, previousId);
    // A hold acquired while the delivery was outside the FIFO covers it too.
    const reason = this.holdReasonFor(key);
    if (reason && this.heldQueues.get(key)?.revision !== holdRevision) {
      await this.holdQueue(key, reason, { keepHeld: true });
    }
  }

  private restoreMembers(
    key: string,
    members: readonly ThreadTurnQueueEntry[],
    previousId: string | undefined,
  ): void {
    const fifo = this.fifoFor(key);
    let after = previousId;
    for (const member of members) {
      restoreAfter(fifo, member, after);
      after = member.id;
    }
  }

  /** Finish all asynchronous preparation before checking any member's final
   * evidence. Keep the retry list in step with what actually reached send. */
  private prepareDeliveryMembers(members: ThreadTurnQueueEntry[]): Promise<() => ThreadTurnQueueEntry[]> | undefined {
    const prepare = this.options.prepareInput;
    const guarded = members.some((member) => member.id.startsWith(GUARDED_ENTRY_PREFIX));
    if (!prepare && !guarded) return undefined;
    const rejectUnsent = (error: unknown): never => {
      this.options.onDispatchNotSent?.(members);
      throw error;
    };
    let inputs;
    try {
      inputs = members.map((member) => prepare?.(member));
    } catch (error) {
      return rejectUnsent(error);
    }
    if (!guarded && !inputs.some(Boolean)) return undefined;
    return Promise.all(members.map(async (member, index) => {
      const input = inputs[index];
      return input ? { ...member, input: await input } : member;
    })).then(async (prepared) => {
      if (!guarded) return () => prepared;
      const checks = await Promise.all(members.map(async ({ id }) => {
        if (!id.startsWith(GUARDED_ENTRY_PREFIX)) return undefined;
        const guard = this.dispatchGuards.get(id);
        return guard && await guard.prepare() ? guard.current : () => false;
      }));
      return () => {
        const rejected: ThreadTurnQueueEntry[] = [];
        const delivery = prepared.filter((_, index) => {
          if (checks[index]?.() !== false) return true;
          rejected.push(members[index]!);
          return false;
        });
        if (!rejected.length) return delivery;
        const ids = new Set(rejected.map(({ id }) => id));
        members.splice(0, members.length, ...members.filter((member) => !ids.has(member.id)));
        for (const entry of rejected) {
          this.recentlyAdmittedEntries.delete(entry.id);
          void this.emit({ type: "cancelled", entry, recheck: true }).catch(() => undefined);
        }
        if (!members.length) throw new ThreadTurnQueueDispatchCancelled("Queued evidence changed");
        return delivery;
      };
    }).catch(rejectUnsent);
  }

  private async startEntry(
    entry: ThreadTurnQueueEntry,
    options?: {
      deferFailureEvent?: boolean;
      /** The queued entries a combined `entry` delivers; each is reported. */
      members?: ThreadTurnQueueEntry[];
    },
  ): Promise<ThreadTurnQueueStartResult> {
    if (!options?.members) {
      const prepared = this.prepareDispatch(entry);
      if (typeof prepared === "string") throw new ThreadTurnQueueDispatchRefused(prepared);
      entry = prepared;
    }
    const key = this.keyFor(entry);
    const members = options?.members ?? [entry];
    const attempt = Symbol("queue admission");
    this.applyAdmission(key, { type: "begin", attempt,
      kind: entry.messageOrigin?.reviewAutoFix ? "review-auto-fix" : "start" });
    for (const member of members) this.rememberAdmittedEntry({ entryId: member.id });
    let accepted: ThreadTurnQueueStartResult | undefined;
    try {
      const refreshed = this.prepareDeliveryMembers(members);
      const deliveryMembers = refreshed ? (await refreshed)() : members;
      const delivery = combineQueuedDelivery(deliveryMembers);
      const result = await this.options.startTurn(delivery);
      accepted = result;
      const admission = this.applyAdmission(key, { type: "acknowledge", attempt, turnId: result.turnId });
      if (admission.phase !== "acknowledged" || admission.attempt !== attempt) return result;
      // Completion may precede the acknowledgement. Publish start then terminal,
      // without resurrecting a running entry for the already completed turn.
      if (!admission.terminal) {
        this.runningEntries.set(key, { entry: delivery, turnId: result.turnId,
          ...(members.length > 1 ? { members: deliveryMembers } : {}) });
      }
      for (const member of members) {
        this.rememberAdmittedEntry({
          entryId: member.id,
          turnId: result.turnId,
        });
      }
      try {
        await this.emitForMembers(deliveryMembers, (member) => ({ type: "started", entry: member, turnId: result.turnId }));
      } finally {
        // A terminal buffered during native submission/publication still owns
        // completion even when the started observer rejects.
        const completedAdmission = this.admissions.get(key);
        const acknowledgedAdmission =
          completedAdmission?.phase === "acknowledged" && completedAdmission.attempt === attempt
            ? completedAdmission : undefined;
        const terminal = acknowledgedAdmission?.terminal;
        if (terminal) {
          if (admission.terminal) {
            this.rememberTerminal(key, terminal.turnId);
            try {
              await this.emitForMembers(deliveryMembers, (member) =>
                ({ type: "terminal", entry: member, turnId: terminal.turnId, status: terminal.status }));
            } finally {
              this.options.providerConcurrency?.releaseSlot(
                entry.backend,
                key,
                terminal.status === "turn/failed"
                  ? "failed"
                  : terminal.status === "turn/cancelled"
                    ? "cancelled"
                    : "completed",
              );
              if (terminal.status === "turn/failed" && !terminal.timedQuotaHold) {
                await this.holdAfterTurnFailure(key, terminal.errorMessage);
              }
            }
          } else {
            await this.settleRelease(key, { backend: entry.backend, threadId: entry.threadId, ...terminal });
          }
        } else if (acknowledgedAdmission?.idleRelease) {
          try {
            await this.settleRelease(key, {
              backend: entry.backend,
              threadId: entry.threadId,
              ...acknowledgedAdmission.idleRelease,
            });
          } finally {
            const lateAdmission = this.admissions.get(key);
            const lateTerminal =
              lateAdmission?.phase === "acknowledged" && lateAdmission.attempt === attempt
                ? lateAdmission.terminal : undefined;
            if (lateTerminal) {
              if (lateTerminal.status !== "idle") {
                this.rememberTerminal(key, lateTerminal.turnId);
              }
              if (lateTerminal.status === "turn/failed" && !lateTerminal.timedQuotaHold) {
                await this.holdAfterTurnFailure(key, lateTerminal.errorMessage);
              }
            }
          }
        }
      }
      return result;
    } catch (error) {
      // Once the host transfers native ownership, only publication remains.
      // Keep that accepted identity, including unknown native outcomes, so a
      // caller or queued drain cannot restore/resend its immutable input.
      if (accepted) return accepted;
      for (const member of members) this.recentlyAdmittedEntries.delete(member.id);
      if (isRetryableDispatch(error)) throw error;
      const normalized = error instanceof Error ? error : new Error(String(error));
      if (!options?.deferFailureEvent) {
        // A rejected direct admission has no acknowledgement to match. Keep
        // its terminal failure holds; startNext owns holds for queued starts.
        const admission = this.admissions.get(key);
        if (admission && admission.phase !== "idle" && admission.attempt === attempt) {
          for (const terminal of admission.terminals.values()) {
            if (terminal.status === "turn/failed" && !terminal.timedQuotaHold) {
              this.rememberTerminal(key, terminal.turnId);
              await this.holdAfterTurnFailure(key, terminal.errorMessage);
            }
          }
        }
        await this.emit({ type: "failed", entry, error: normalized });
      }
      throw normalized;
    } finally {
      this.applyAdmission(key, { type: "settle", attempt });
      this.notifyDispatchAvailable({ backend: entry.backend, threadId: entry.threadId });
      if (!this.dispatchSuspensions.has(key)) this.scheduleDrain(key);
    }
  }

  private notifyDispatchAvailable(thread: { backend: AppServerBackendKind; threadId: ThreadIdentifier }): void {
    if (this.closed) return;
    const key = this.keyFor(thread);
    if (
      this.dispatchSuspensions.has(key)
      || this.admissions.has(key)
      || this.runningEntries.has(key)
      || (this.options.isThreadActive?.(thread) ?? false)
    ) {
      return;
    }
    this.options.onDispatchAvailable?.(thread);
  }

  private applyAdmission(key: string, event: QueueAdmissionEvent): QueueAdmission {
    const next = transitionQueueAdmission(this.admissions.get(key) ?? { phase: "idle" }, event);
    if (next.phase === "idle") this.admissions.delete(key);
    else this.admissions.set(key, next);
    return next;
  }

  private fifoFor(key: string): ThreadTurnFifo {
    const existing = this.queuedEntries.get(key);
    if (existing) return existing;
    const fifo = new ThreadTurnFifo();
    this.queuedEntries.set(key, fifo);
    return fifo;
  }

  private findQueuedEntry(entryId: string): {
    entry: ThreadTurnQueueEntry;
    key: string;
    position: number;
  } | undefined {
    for (const [key, fifo] of this.queuedEntries) {
      if (!fifo.has(entryId)) continue;
      const queue = fifo.entries;
      const index = queue.findIndex((entry) => entry.id === entryId);
      const entry = queue[index];
      if (index >= 0 && entry) {
        return { entry, key, position: index + 1 };
      }
    }
    return undefined;
  }

  private async holdAfterTurnFailure(
    key: string,
    errorMessage?: string,
  ): Promise<void> {
    const reason = errorMessage
      ?? "The previous turn failed. Review the error before retrying queued messages.";
    // An immediate start's release may already have applied this hold.
    if (this.holdReasonFor(key) === reason
      && this.fifoFor(key).entries.every((entry) =>
        entry.manualReleaseRequired && entry.holdReason === reason)) return;
    await this.holdQueue(key, reason);
  }

  /**
   * Holds the whole FIFO for `reason`. A failed or refused start holds every
   * entry for review, whatever else held it. With `keepHeld`, an entry that
   * is already held keeps its reason, so a lock's own hold still releases on
   * unlock and a failure's still waits for Retry.
   */
  private async holdQueue(
    key: string,
    reason: string,
    options: { keepHeld?: boolean; skipPaused?: boolean; deferred?: ReadonlySet<string> } = {},
  ): Promise<void> {
    const queue = this.queuedEntries.get(key)?.entries;
    if (!queue?.length) return;
    const heldEntries: Array<{ entry: ThreadTurnQueueEntry; index: number }> = [];
    for (let index = 0; index < queue.length; index += 1) {
      const current = queue[index];
      if (!current) continue;
      if (reason === QUOTA_HOLD_REASON && this.options.isQuotaHeld
        && !this.isQuotaHeld(current) && !options.deferred?.has(current.id)) continue;
      if ((options.keepHeld && current.manualReleaseRequired) || (options.skipPaused && current.paused)
        || current.holdReason === QUOTA_HOLD_REASON) continue;
      this.options.providerConcurrency?.cancelWait(current.id);
      const { concurrencyWait: _wait, ...restCurrent } = current;
      const held = {
        ...restCurrent,
        manualReleaseRequired: true,
        holdReason: reason,
      };
      queue[index] = held;
      heldEntries.push({ entry: held, index });
    }
    if (reason !== QUOTA_HOLD_REASON || heldEntries.length > 0) this.addHoldReason(key, reason);
    // Hold the entire FIFO before publication can cancel or release a row.
    // Later controls own any entries they replace while these events await.
    for (const { entry: held, index: position } of heldEntries) {
      const entries = this.queuedEntries.get(key)?.entries;
      const index = entries?.[position] === held ? position : entries?.indexOf(held) ?? -1;
      if (index < 0) continue;
      await this.emit({
        type: "held",
        entry: held,
        position: index + 1,
        reason,
      });
    }
  }

  private async clearQueueHold(key: string, retried: ThreadTurnQueueEntry): Promise<void> {
    const queue = this.queuedEntries.get(key)?.entries ?? [];
    // Finish this release before publication yields to another hold. That
    // hold must cover the whole waiting FIFO without retaining old causes.
    const released: Array<{ entry: ThreadTurnQueueEntry; index: number }> = [];
    const retained = new Set<string>();
    for (const [index, current] of queue.entries()) {
      if (current.id !== retried.id && (retried.holdReason === QUOTA_HOLD_REASON || current.holdReason === QUOTA_HOLD_REASON)) {
        if (current.holdReason) retained.add(current.holdReason);
        continue;
      }
      const entry = { ...current, manualReleaseRequired: undefined, holdReason: undefined };
      queue[index] = entry;
      released.push({ entry, index });
    }
    const hold = this.heldQueues.get(key);
    const reasons = hold?.reasons.filter((reason) => retained.has(reason)) ?? [];
    if (hold && reasons.length) this.heldQueues.set(key, { ...hold, reasons });
    else this.heldQueues.delete(key);
    const remaining = this.heldQueues.get(key);
    for (const { entry, index } of released) {
      // Retry answered only the old review. Never publish its release over
      // a newer hold, or resurrect an entry cancelled during publication.
      if (this.heldQueues.get(key) !== remaining) return;
      const currentIndex = queue[index]?.id === entry.id ? index : queue.findIndex(current => current.id === entry.id);
      const current = queue[currentIndex];
      if (!current || current.manualReleaseRequired) continue;
      await this.emit({ type: "queued", entry: current, position: currentIndex + 1 });
    }
  }

  private lastHoldError(key: string): Error | undefined {
    const reason = this.holdReasonFor(key);
    return reason ? new Error(reason) : undefined;
  }

  /** The newest reason a FIFO is held for: what an entry joining it waits on. */
  private holdReasonFor(key: string): string | undefined {
    return this.heldQueues.get(key)?.reasons.at(-1);
  }

  private joiningHoldReason(key: string, entry: ThreadTurnQueueDispatchCandidate): string | undefined {
    const reasons = this.heldQueues.get(key)?.reasons;
    return reasons?.findLast(reason => reason !== QUOTA_HOLD_REASON || entry.backend !== "acp:antigravity"
      || !this.options.isQuotaHeld || this.isQuotaHeld(entry));
  }

  private addHoldReason(key: string, reason: string): void {
    const reasons = (this.heldQueues.get(key)?.reasons ?? []).filter((current) => current !== reason);
    this.holdRevision += 1;
    this.heldQueues.set(key, { reasons: [...reasons, reason], revision: this.holdRevision });
  }

  /**
   * Ends a FIFO's hold once no entry in it is held: after an unlock released
   * the front, the held ones behind can start, finish or be cancelled.
   */
  private dropSpentHold(key: string): void {
    if (!this.heldQueues.has(key)) return;
    const queue = this.queuedEntries.get(key)?.entries ?? [];
    if (!queue.some((entry) => entry.manualReleaseRequired)) this.heldQueues.delete(key);
  }

  /** Holds an entry joining a held FIFO, keeping a reason it already has. */
  private heldByQueue(key: string, entry: ThreadTurnQueueEntry): ThreadTurnQueueEntry {
    const reason = this.joiningHoldReason(key, entry);
    if (!reason) return entry;
    return { ...entry, manualReleaseRequired: true, holdReason: entry.holdReason ?? reason };
  }

  private rememberTerminal(key: string, turnId: string): void {
    this.recentlyProcessedTerminals.add(JSON.stringify([key, turnId]));
    while (this.recentlyProcessedTerminals.size > RECENT_TERMINAL_TURN_LIMIT) {
      const oldest = this.recentlyProcessedTerminals.values().next().value;
      if (oldest === undefined) break;
      this.recentlyProcessedTerminals.delete(oldest);
    }
  }

  private rememberAdmittedEntry(entry: AdmittedEntry): void {
    if (entry.turnId !== undefined) this.heldAdmissionReasons.delete(entry.entryId);
    this.recentlyAdmittedEntries.delete(entry.entryId);
    this.recentlyAdmittedEntries.set(entry.entryId, entry);
    while (this.recentlyAdmittedEntries.size > RECENT_ADMITTED_ENTRY_LIMIT) {
      const oldestId = this.recentlyAdmittedEntries.keys().next().value;
      if (typeof oldestId !== "string") break;
      this.recentlyAdmittedEntries.delete(oldestId);
    }
  }

  private keyFor(params: {
    backend: AppServerBackendKind;
    threadId: ThreadIdentifier;
  }): string {
    return buildThreadIdentityKey(params.backend, params.threadId);
  }

  private async emit(event: ThreadTurnQueueLifecycleEvent): Promise<void> {
    if (event.type === "started" || event.type === "cancelled") this.dispatchGuards.delete(event.entry.id);
    await this.options.onLifecycle?.(event);
  }

  /**
   * One event per member of a delivery. An observer that rejects for one
   * member does not keep the others from hearing theirs; the first rejection
   * is rethrown once every member has been told.
   */
  private async emitForMembers(
    members: readonly ThreadTurnQueueEntry[],
    event: (member: ThreadTurnQueueEntry) => ThreadTurnQueueLifecycleEvent,
  ): Promise<void> {
    let failure: { error: unknown } | undefined;
    for (const member of members) {
      try {
        const notification = event(member);
        if (notification.type === "terminal" && member !== members.at(-1)) notification.moreMembers = true;
        await this.emit(notification);
      } catch (error) {
        failure ??= { error };
      }
    }
    if (failure) throw failure.error;
  }

  private now(): number {
    return this.options.now?.() ?? Date.now();
  }
}
