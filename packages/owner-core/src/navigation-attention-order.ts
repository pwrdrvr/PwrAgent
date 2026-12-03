import { buildThreadIdentityKey, type NavigationThreadSummary } from "@pwragent/shared/contracts/navigation";
import { isNavigationThreadInAttention } from "@pwragent/shared/contracts/thread-snooze";

type Member = {
  active: boolean;
  rank: number;
  updatedAt: number;
  /** Canonical turn identity prevents replayed boundaries from moving a rank. */
  eventTurnId?: string;
  /** Membership-scoped replay protection, charged to the owner's Attention budget. */
  observedTurnIds?: readonly string[];
  eventTracked?: boolean;
  awaitingBaseline?: boolean;
  /** Observation clock value of the boundary or listing that last decided this member. */
  observedAt?: number;
};

export type NavigationAttentionRowEdit = { row: NavigationThreadSummary; position: number };

export type NavigationAttentionOrder = {
  members: Map<string, Member>;
  nextRank: number;
  /**
   * Members a boundary or listing removed, by the observation value of that
   * removal. An older listing cannot admit them again; the first listing that
   * began after the removal decides them and drops the entry.
   */
  removed?: Map<string, number>;
  /**
   * When the newest complete listing applied here began. That listing decided
   * every thread it did not admit, so an older one cannot admit it either.
   */
  listedAt?: number;
};

type AttentionTurn = {
  previous: NavigationAttentionOrder;
  key: string;
  active: boolean;
  turnId?: string;
  promoteOnTurnEnd: boolean;
  /** This boundary's observation clock value. */
  observedAt?: number;
};

export function navigationAttentionTurnMember(params: AttentionTurn): Member | undefined {
  // Optimistic starts identify admission, not a second provider turn.
  const turnId = params.turnId?.startsWith("pending:") ? undefined : params.turnId;
  const previous = params.previous.members.get(params.key);
  const observedTurnIds = previous?.observedTurnIds ?? (previous?.eventTurnId ? [previous.eventTurnId] : []);
  if (turnId && turnId !== previous?.eventTurnId && observedTurnIds.includes(turnId)) return undefined;
  if (previous?.active === params.active && (!turnId || previous.eventTurnId === turnId)) return undefined;
  // An old completion cannot finish a newer live turn.
  if (!params.active && previous?.active && previous.eventTurnId && turnId
    && previous.eventTurnId !== turnId) return undefined;
  const newTurn = Boolean(turnId && previous?.eventTurnId !== turnId);
  const move = !previous || (params.active ? !previous.active || (newTurn && Boolean(previous.eventTurnId))
    : (!previous.active && newTurn) || params.promoteOnTurnEnd);
  const rank = move ? params.previous.nextRank : previous.rank;
  return { active: params.active, rank, updatedAt: previous?.updatedAt ?? 0,
    observedTurnIds: turnId && !observedTurnIds.includes(turnId) ? [...observedTurnIds, turnId] : observedTurnIds,
    eventTurnId: params.active ? turnId : turnId ?? previous?.eventTurnId, eventTracked: true, awaitingBaseline: true,
    ...(params.observedAt !== undefined ? { observedAt: params.observedAt } : {}) };
}

export function observeNavigationAttentionTurn(params: AttentionTurn): NavigationAttentionOrder {
  const member = navigationAttentionTurnMember(params);
  if (!member) return params.previous;
  const members = new Map(params.previous.members);
  members.set(params.key, member);
  let removed = params.previous.removed;
  if (removed?.has(params.key)) {
    removed = new Map(removed);
    removed.delete(params.key);
  }
  return { members, nextRank: Math.max(params.previous.nextRank, member.rank + 1), ...(removed?.size ? { removed } : {}),
    ...(params.previous.listedAt !== undefined ? { listedAt: params.previous.listedAt } : {}) };
}

/** A boundary took the member out of Attention (archive, or a seen idle thread). */
export function removeNavigationAttentionMember(params: {
  previous: NavigationAttentionOrder;
  key: string;
  observedAt: number;
}): NavigationAttentionOrder {
  const members = new Map(params.previous.members);
  members.delete(params.key);
  const removed = new Map(params.previous.removed);
  removed.set(params.key, params.observedAt);
  return { ...params.previous, members, removed };
}

/** Whether something in the order was observed after a listing that began at `observedAt`. */
export function navigationAttentionOrderFollows(order: NavigationAttentionOrder, observedAt: number): boolean {
  if ((order.listedAt ?? 0) > observedAt) return true;
  for (const member of order.members.values()) if ((member.observedAt ?? 0) > observedAt) return true;
  for (const at of order.removed?.values() ?? []) if (at > observedAt) return true;
  return false;
}

export function navigationAttentionIdentity(thread: NavigationThreadSummary): string {
  return JSON.stringify([
    thread.federation?.ref.target.scope === "remote"
      ? thread.federation.ref.target.instanceId
      : null,
    thread.source,
    thread.id,
  ]);
}

type AttentionEligibilityContext = {
  now?: number;
  isFiled?: (thread: NavigationThreadSummary) => boolean;
  inputRequestThreadKeys?: ReadonlySet<string>;
  approvalRequestThreadKeys?: ReadonlySet<string>;
  userInputRequestThreadKeys?: ReadonlySet<string>;
  openQuestionThreadKeys?: ReadonlySet<string>;
};

function eligibleForRank(thread: NavigationThreadSummary, context?: AttentionEligibilityContext): boolean {
  if (context?.isFiled?.(thread)) return false;
  const localKey = !thread.federation ? buildThreadIdentityKey(thread.source, thread.id) : undefined;
  const needsInput = localKey !== undefined
    && ((context?.inputRequestThreadKeys?.has(localKey) ?? false)
      || (context?.approvalRequestThreadKeys?.has(localKey) ?? false)
      || (context?.userInputRequestThreadKeys?.has(localKey) ?? false));
  const hasOpenQuestion = thread.hasOpenQuestion === true
    || (localKey !== undefined && (context?.openQuestionThreadKeys?.has(localKey) ?? false));
  return isNavigationThreadInAttention(thread, {
    now: context?.now ?? Date.now(),
    needsInput,
    hasOpenQuestion,
  });
}

function compareRankInputs(left: NavigationThreadSummary, right: NavigationThreadSummary): number {
  return (left.updatedAt ?? 0) - (right.updatedAt ?? 0)
    || navigationAttentionIdentity(right).localeCompare(navigationAttentionIdentity(left));
}

function listedMember(thread: NavigationThreadSummary, previous: Member | undefined, promoteOnTurnEnd: boolean,
  nextRank: number, observedAt: number | undefined): Member {
  // Worker activity keeps membership, but ordering still follows parent turns.
  const observedActive = thread.threadStatus === "active";
  const active = previous?.awaitingBaseline ? previous.active : observedActive;
  const updatedAt = thread.updatedAt ?? 0;
  const started = active && previous?.active === false;
  const finished = !active && (previous?.active === true
    || (previous?.active === false && !previous.eventTracked && updatedAt > previous.updatedAt));
  const rank = !previous || started || (finished && promoteOnTurnEnd) ? nextRank : previous.rank;
  const awaitingBaseline = previous?.awaitingBaseline && observedActive !== active;
  const memberObservedAt = awaitingBaseline ? previous?.observedAt : observedAt ?? previous?.observedAt;
  return { active, rank, updatedAt,
    ...(previous?.eventTurnId ? { eventTurnId: previous.eventTurnId } : {}),
    ...(previous?.observedTurnIds ? { observedTurnIds: previous.observedTurnIds } : {}),
    ...(previous?.eventTracked ? { eventTracked: true } : {}),
    ...(awaitingBaseline ? { awaitingBaseline: true } : {}),
    ...(memberObservedAt !== undefined ? { observedAt: memberObservedAt } : {}),
  };
}

/** The new listing is newer than the view's boundaries and has the same inventory.
 * Unchanged rows would keep their rank and eligibility in a full reconciliation. */
export function reconcileNavigationAttentionDelta(params: {
  order: NavigationAttentionOrder;
  rows: ReadonlyMap<string, NavigationAttentionRowEdit>;
  promoteOnTurnEnd: boolean;
  observedAt: number;
  now?: number;
  isFiled?: (thread: NavigationThreadSummary) => boolean;
  inputRequestThreadKeys?: ReadonlySet<string>;
  approvalRequestThreadKeys?: ReadonlySet<string>;
  userInputRequestThreadKeys?: ReadonlySet<string>;
  openQuestionThreadKeys?: ReadonlySet<string>;
}): { members: Map<string, Member | undefined>; nextRank: number } {
  let nextRank = params.order.nextRank;
  const members = new Map<string, Member | undefined>();
  const context: AttentionEligibilityContext = {
    now: params.now,
    isFiled: params.isFiled,
    inputRequestThreadKeys: params.inputRequestThreadKeys,
    approvalRequestThreadKeys: params.approvalRequestThreadKeys,
    userInputRequestThreadKeys: params.userInputRequestThreadKeys,
    openQuestionThreadKeys: params.openQuestionThreadKeys,
  };
  for (const [key, { row: thread }] of [...params.rows].sort(([, left], [, right]) =>
    compareRankInputs(left.row, right.row) || left.position - right.position)) {
    const previous = params.order.members.get(key);
    const member = eligibleForRank(thread, context)
      ? listedMember(thread, previous, params.promoteOnTurnEnd, nextRank, params.observedAt)
      : !params.isFiled?.(thread) && !thread.codexNativeSubAgent && previous?.awaitingBaseline && previous.active ? previous : undefined;
    if (member?.rank === nextRank) nextRank++;
    members.set(key, member);
  }
  return { members, nextRank };
}

/** Count the retained member record with room for any observation timestamp. */
export function navigationAttentionMemberBytes(key: string, member: Member | undefined): number {
  if (!member) return 0;
  const { observedAt, ...fields } = member;
  return Buffer.byteLength(JSON.stringify([key, fields])) + (observedAt === undefined ? 1 : 32);
}

/**
 * Reconcile owner metadata, never a visible page; incomplete coverage cannot remove unseen members.
 *
 * `observedAt` is the observation clock value taken when the listing began.
 * Reads for one view overlap, and a read can be served a scan that began
 * before a boundary the store has already applied, so a listing can be older
 * than what the order already holds. A member decided, or removed, by a
 * later boundary or listing is left as it is. Rows from a peer are as fresh
 * as the viewer's peer summary cache, which this value does not describe.
 */
export function reconcileNavigationAttentionOrder(params: {
  previous?: NavigationAttentionOrder;
  threads: readonly NavigationThreadSummary[];
  promoteOnTurnEnd: boolean;
  complete?: boolean;
  observedAt?: number;
  now?: number;
  isFiled?: (thread: NavigationThreadSummary) => boolean;
  inputRequestThreadKeys?: ReadonlySet<string>;
  approvalRequestThreadKeys?: ReadonlySet<string>;
  userInputRequestThreadKeys?: ReadonlySet<string>;
  openQuestionThreadKeys?: ReadonlySet<string>;
  onListed?: (key: string) => void;
}): NavigationAttentionOrder {
  const { observedAt } = params;
  const context: AttentionEligibilityContext = {
    now: params.now,
    isFiled: params.isFiled,
    inputRequestThreadKeys: params.inputRequestThreadKeys,
    approvalRequestThreadKeys: params.approvalRequestThreadKeys,
    userInputRequestThreadKeys: params.userInputRequestThreadKeys,
    openQuestionThreadKeys: params.openQuestionThreadKeys,
  };
  const follows = (at: number | undefined): boolean => observedAt !== undefined && at !== undefined && at > observedAt;
  const members = params.complete === false ? new Map(params.previous?.members) : new Map<string, Member>();
  // Newly accepted turns can precede provider list visibility. Their owner
  // event ranks survive that absence until a baseline or removal confirms it.
  for (const [key, member] of params.previous?.members ?? []) {
    if (member.awaitingBaseline || follows(member.observedAt)) members.set(key, member);
  }
  const removed = new Map<string, number>();
  for (const [key, at] of params.previous?.removed ?? []) {
    if (follows(at)) removed.set(key, at);
  }
  // This listing has no say over a member or removal observed after it began,
  // nor over a non-member a newer complete listing already left out.
  const decides = (key: string): boolean => {
    const member = params.previous?.members.get(key);
    return !follows(member?.observedAt) && !removed.has(key) && (member !== undefined || !follows(params.previous?.listedAt));
  };
  for (const thread of params.threads) {
    const key = navigationAttentionIdentity(thread);
    const previous = params.previous?.members.get(key);
    if (decides(key) && (!eligibleForRank(thread, context)
      && (!previous?.awaitingBaseline || !previous.active || thread.codexNativeSubAgent !== undefined || params.isFiled?.(thread)))) members.delete(key);
  }
  let nextRank = params.previous?.nextRank ?? 1;
  const eligible = params.threads
    .filter((thread) => eligibleForRank(thread, context) && decides(navigationAttentionIdentity(thread)))
    .sort(compareRankInputs);
  for (const thread of eligible) {
    const key = navigationAttentionIdentity(thread);
    const previous = params.previous?.members.get(key);
    const member = listedMember(thread, previous, params.promoteOnTurnEnd, nextRank, observedAt);
    if (member.rank === nextRank) nextRank++;
    if (!member.awaitingBaseline) params.onListed?.(key);
    members.set(key, member);
  }
  // A member this listing took out stays out for any older listing.
  if (observedAt !== undefined) {
    for (const key of params.previous?.members.keys() ?? []) {
      if (!members.has(key)) removed.set(key, observedAt);
    }
  }
  const listedAt = params.complete !== false && observedAt !== undefined
    && !follows(params.previous?.listedAt) ? observedAt : params.previous?.listedAt;
  return { members, nextRank, ...(removed.size ? { removed } : {}), ...(listedAt !== undefined ? { listedAt } : {}) };
}
