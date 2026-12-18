import type {
  ListThreadTodosResponse,
  RunThreadTodoActionRequest,
  ThreadTodo,
  ThreadTodoMergeMethodPreferences,
} from "@pwragent/shared/contracts/thread-todos";
import {
  threadTodoSeenExecutionMode,
  threadTodoSeenNativeAccessMode,
  threadTodoSteps,
} from "@pwragent/shared/contracts/thread-todos";
import {
  canonicalRepositoryKeyFromPrUrl,
  sharesCanonicalRepository,
  todoCardCanonicalRepositoryKeys,
  todoProjectCanonicalRepositoryKeys,
} from "@pwragent/shared/factory-federation";
import { normalizeFactoryPrUrl } from "@pwragent/shared/factory-walkthrough";
import { isToolManagedWorktreePath } from "@pwragent/shared/worktree-paths";
import type { FactoryRow } from "./factory-board";
import {
  projectRecentHandoffs,
  sameFactoryProjectKey,
  type FactoryHandoff,
} from "./factory-handoffs";
import { isFactoryThreadOffline, threadTodoUrl } from "./prepare-for-merge";

const PR_NUMBER_IN_URL = /\/(?:pull|merge_requests)\/(\d+)(?:[/?#]|$)/i;

export function prUrlKey(url: string | undefined): string {
  if (!url) return "";
  return normalizeFactoryPrUrl(url) ?? url.toLowerCase();
}

export function todoOwnerKey(card: Pick<ThreadTodo, "federationTarget">): string {
  return card.federationTarget?.scope === "remote" ? card.federationTarget.instanceId : "local";
}

export interface FederatedTodoSnapshotState {
  lastSeq: number;
  cardsByOwner: ReadonlyMap<string, readonly ThreadTodo[]>;
  disconnectedInstanceIds: ReadonlySet<string>;
  peerLabels: ReadonlyMap<string, string>;
  todos: readonly ThreadTodo[];
  mergeMethods?: ThreadTodoMergeMethodPreferences;
  loadError: string;
}

export function createEmptyFederatedTodoSnapshotState(): FederatedTodoSnapshotState {
  return {
    lastSeq: 0,
    cardsByOwner: new Map(),
    disconnectedInstanceIds: new Set(),
    peerLabels: new Map(),
    todos: [],
    loadError: "",
  };
}

/**
 * Reconciles a federated `listThreadTodos` snapshot into per-owner state.
 *
 * Guarantees:
 * - Out-of-order responses (`seq < state.lastSeq`) are ignored so late peer
 *   snapshots never overwrite newer state.
 * - Disconnected peers retain their last observed cards marked stale in
 *   `disconnectedInstanceIds` instead of silently vanishing.
 * - Reconnecting peers replace stale cards with fresh ones and clear their
 *   stale status.
 */
export function reconcileFederatedTodoSnapshot(
  state: FederatedTodoSnapshotState,
  incoming: {
    seq: number;
    response: ListThreadTodosResponse;
    peerStatuses?: ReadonlyMap<string, { label: string; connected: boolean }>;
  },
): FederatedTodoSnapshotState {
  if (incoming.seq < state.lastSeq) return state;

  const peerLabels = new Map(state.peerLabels);
  const disconnected = new Set<string>();
  const busyOwners = new Set<string>();
  const incomingByOwner = new Map<string, ThreadTodo[]>();

  for (const card of incoming.response.todos) {
    const owner = todoOwnerKey(card);
    let bucket = incomingByOwner.get(owner);
    if (!bucket) {
      bucket = [];
      incomingByOwner.set(owner, bucket);
    }
    bucket.push(card);
  }

  for (const instance of incoming.response.unavailableInstances ?? []) {
    peerLabels.set(instance.instanceId, instance.label);
    if (instance.reason === "disconnected") {
      disconnected.add(instance.instanceId);
    }
  }
  // Authoritative peer connectivity comes from `unavailableInstances` in this
  // snapshot; `peerStatuses` only enriches display labels so stale health
  // never traps a reconnected zero-card peer as offline.
  for (const [instanceId, info] of incoming.peerStatuses ?? []) {
    if (info.label) peerLabels.set(instanceId, info.label);
  }
  for (const busy of incoming.response.busyThreads ?? []) {
    busyOwners.add(busy.federationTarget.instanceId);
  }

  const nextByOwner = new Map<string, readonly ThreadTodo[]>();
  nextByOwner.set("local", incomingByOwner.get("local") ?? []);

  // Keep cards for every fresh remote owner, and retain previously observed
  // cards for disconnected or busy peers so the UI can mark them stale.
  const allRemoteOwners = new Set<string>([
    ...state.cardsByOwner.keys(),
    ...incomingByOwner.keys(),
    ...disconnected,
  ]);
  allRemoteOwners.delete("local");

  for (const owner of allRemoteOwners) {
    const fresh = incomingByOwner.get(owner);
    if (disconnected.has(owner) || busyOwners.has(owner)) {
      const preserved = fresh && fresh.length > 0 ? fresh : state.cardsByOwner.get(owner);
      if (preserved && preserved.length > 0) {
        nextByOwner.set(owner, preserved);
      }
      continue;
    }
    if (fresh && fresh.length > 0) {
      nextByOwner.set(owner, fresh);
    }
  }

  const seenIds = new Set<string>();
  const merged: ThreadTodo[] = [];
  for (const bucket of nextByOwner.values()) {
    for (const card of bucket) {
      if (seenIds.has(card.id)) continue;
      seenIds.add(card.id);
      merged.push(card);
    }
  }
  merged.sort((left, right) => {
    if (right.createdAt !== left.createdAt) return right.createdAt - left.createdAt;
    return left.id < right.id ? -1 : left.id > right.id ? 1 : 0;
  });

  return {
    lastSeq: incoming.seq,
    cardsByOwner: nextByOwner,
    disconnectedInstanceIds: disconnected,
    peerLabels,
    todos: merged,
    mergeMethods: incoming.response.mergeMethods ?? state.mergeMethods,
    loadError: incoming.response.errors?.join(" · ") ?? "",
  };
}

export interface ProjectTodoFilterContext {
  projectKey: string;
  projectRepositoryKeys?: ReadonlySet<string> | readonly string[];
  recent?: readonly FactoryHandoff[];
  rows?: readonly FactoryRow[];
}

/**
 * Matches local and federated to-do cards belonging to the selected Factory
 * project in O(H + R + T).
 *
 * Cross-machine joins rely strictly on canonical repository identity
 * (`provider/org/repo`) so differing checkout paths for the same repository
 * join while distinct repositories sharing a directory basename never collide.
 */
export function filterProjectDecisionTodos(
  todos: readonly ThreadTodo[] | undefined,
  projectKeyOrContext: string | ProjectTodoFilterContext,
  recentArg: readonly FactoryHandoff[] = [],
): ThreadTodo[] | undefined {
  if (!todos) return undefined;
  const context: ProjectTodoFilterContext = typeof projectKeyOrContext === "string"
    ? { projectKey: projectKeyOrContext, recent: recentArg }
    : projectKeyOrContext;
  const projectKey = context.projectKey;
  const repoSet = new Set<string>(context.projectRepositoryKeys ?? []);
  const scopedHandoffs = projectRecentHandoffs(context.recent ?? [], projectKey, repoSet);

  const threads = new Set<string>();
  const openPrThreads = new Set<string>();
  const prs = new Set<string>();
  for (const item of scopedHandoffs) {
    threads.add(item.threadRef);
    if (item.kind === "policy" || item.kind === "brief") openPrThreads.add(item.threadRef);
    const key = prUrlKey(item.prUrl);
    if (key) prs.add(key);
  }
  const boardThreadRefs = new Set<string>();
  for (const row of context.rows ?? []) {
    if (row.pr?.url) {
      const key = prUrlKey(row.pr.url);
      if (key) prs.add(key);
      const fromUrl = canonicalRepositoryKeyFromPrUrl(row.pr.url);
      if (fromUrl) repoSet.add(fromUrl);
    }
    if (row.linkedThread?.threadRef) boardThreadRefs.add(row.linkedThread.threadRef);
    for (const thread of row.pr?.localState?.threads ?? []) {
      boardThreadRefs.add(thread.threadRef);
    }
  }

  const hasProjectRepo = repoSet.size > 0;

  return todos.filter((card) => {
    const cardRepos = todoCardCanonicalRepositoryKeys(card);
    const cardThread = threadTodoUrl(card);

    if (card.federationTarget) {
      // An explicit targetProject overrides the raising thread's repository;
      // never fall back to sourceProject or boardThreadRefs when targetProject
      // points at a different or unkeyed remote project.
      if (card.targetProject) {
        const targetRepos = todoProjectCanonicalRepositoryKeys(card.targetProject);
        return hasProjectRepo && targetRepos.length > 0 && sharesCanonicalRepository(targetRepos, repoSet);
      }
      // Never collide distinct repositories sharing a basename or path.
      if (cardRepos.length > 0) {
        return hasProjectRepo && sharesCanonicalRepository(cardRepos, repoSet);
      }
      // Older peers without repositoryKey on ThreadTodoProject can still match
      // only through an explicit linked PR or board/handoff thread reference.
      if (card.action?.type === "merge_pull_request") {
        const prKey = prUrlKey(card.action.pullRequest);
        if (prKey && prs.has(prKey)) return true;
      }
      return !!cardThread && (boardThreadRefs.has(cardThread) || threads.has(cardThread));
    }

    if (card.targetProject) {
      const targetRepos = todoProjectCanonicalRepositoryKeys(card.targetProject);
      if (hasProjectRepo && targetRepos.length > 0) {
        return sharesCanonicalRepository(targetRepos, repoSet);
      }
      return sameFactoryProjectKey(card.targetProject.key, projectKey);
    }

    const sourceRepos = todoProjectCanonicalRepositoryKeys(card.sourceProject);
    if (hasProjectRepo && sourceRepos.length > 0) {
      return sharesCanonicalRepository(sourceRepos, repoSet);
    }
    if (sameFactoryProjectKey(card.sourceProject?.key, projectKey)) return true;
    if (hasProjectRepo && cardRepos.length > 0 && sharesCanonicalRepository(cardRepos, repoSet)) return true;

    // A new worktree can file its card under its own checkout. Recover the project
    // from this operator's accepted handoff while respecting explicit destinations.
    if (!cardThread || (!threads.has(cardThread) && !boardThreadRefs.has(cardThread))) return false;
    const isManagedWorktree = !card.sourceProject || isToolManagedWorktreePath(card.sourceProject.path);
    if (card.action?.type === "merge_pull_request") {
      return prs.has(prUrlKey(card.action.pullRequest)) || (isManagedWorktree && openPrThreads.has(cardThread));
    }
    return isManagedWorktree;
  });
}

export interface PartitionedProjectTodos {
  mergeCards: ThreadTodo[];
  decisionCards: ThreadTodo[];
  backlogCards: ThreadTodo[];
}

/** Splits matched Project to-dos into the three Factory morning-workflow lanes. */
export function partitionProjectTodos(cards: readonly ThreadTodo[] | undefined): PartitionedProjectTodos {
  const mergeCards: ThreadTodo[] = [];
  const decisionCards: ThreadTodo[] = [];
  const backlogCards: ThreadTodo[] = [];
  for (const card of cards ?? []) {
    if (card.action?.type === "merge_pull_request") {
      mergeCards.push(card);
    } else if (card.action?.type === "start_thread") {
      backlogCards.push(card);
    } else {
      decisionCards.push(card);
    }
  }
  return { mergeCards, decisionCards, backlogCards };
}

export interface BacklogContinueAfterStatus {
  gated: boolean;
  label: string;
}

/** Formats a backlog `start_thread` card's `continueAfter` gating badge. */
export function formatBacklogContinueAfterStatus(card: Pick<ThreadTodo, "action">): BacklogContinueAfterStatus {
  if (card.action?.type !== "start_thread") return { gated: false, label: "Ready to start" };
  const conditions = card.action.continueAfter?.conditions ?? [];
  if (conditions.length === 0) return { gated: false, label: "Ready to start" };

  const first = conditions[0]!;
  const prMatch = first.prUrl ? PR_NUMBER_IN_URL.exec(first.prUrl) : null;
  let primary: string;
  if (prMatch) {
    const suffix = first.when === "ci_passed"
      ? " CI"
      : first.when === "merge_build"
        ? " merge build"
        : first.when === "pr_merged"
          ? " merge"
          : "";
    primary = `Waiting on PR #${prMatch[1]}${suffix}`;
  } else if (first.subject?.trim() || first.title?.trim()) {
    const label = (first.subject ?? first.title)!.trim();
    const short = label.length > 36 ? `${label.slice(0, 34)}…` : label;
    primary = `Waiting on ${short}`;
  } else if (first.when === "pr_merged") {
    primary = "Waiting on prerequisite PR merge";
  } else if (first.when === "ci_passed" || first.when === "ci_run") {
    primary = "Waiting on CI";
  } else if (first.when === "turn_completed") {
    primary = "Waiting on raising thread";
  } else {
    primary = "Waiting on prerequisite";
  }

  return {
    gated: true,
    label: conditions.length > 1 ? `${primary} (+${conditions.length - 1})` : primary,
  };
}

/** Formats a backlog card into a prefilled project brief draft. */
export function formatBacklogBriefDraft(card: Pick<ThreadTodo, "title" | "detail" | "items" | "action">): string {
  const parts: string[] = [card.title.trim()];
  if (card.detail?.trim()) parts.push(card.detail.trim());
  const steps = threadTodoSteps(card);
  if (steps.length > 0) {
    parts.push(["Proposed plan:", ...steps.map((step) => `- ${step.text}`)].join("\n"));
  }
  if (card.action?.type === "start_thread" && card.action.prompt.trim()) {
    const prompt = card.action.prompt.trim();
    if (prompt !== card.detail?.trim() && prompt !== card.title.trim()) {
      parts.push(`Context from deferred to-do:\n${prompt}`);
    }
  }
  return parts.join("\n\n");
}

export interface BacklogStartHostOption {
  key: string;
  label: string;
  instanceId?: string;
}

/**
 * Builds the `RunThreadTodoActionRequest` for starting a backlog card on the
 * selected host, defaulting to isolated worktree mode and carrying the seen
 * access level for the Full Access gate.
 */
export function buildBacklogStartRequest(params: {
  card: ThreadTodo;
  targetHostKey: string;
  localInstanceId?: string;
}): RunThreadTodoActionRequest {
  const { card, targetHostKey, localInstanceId } = params;
  const ownerKey = todoOwnerKey(card);
  const startOnInstanceId = targetHostKey === ownerKey
    ? undefined
    : targetHostKey === "local"
      ? localInstanceId
      : targetHostKey;
  const startAction = card.action?.type === "start_thread" ? card.action : undefined;
  return {
    id: card.id,
    ...(card.federationTarget ? { federationTarget: card.federationTarget } : {}),
    ...(startOnInstanceId ? { startOnInstanceId } : {}),
    workMode: "worktree",
    ...(startAction ? {
      seenExecutionMode: threadTodoSeenExecutionMode(startAction),
      seenNativeAccessMode: threadTodoSeenNativeAccessMode(startAction),
    } : {}),
  };
}

export interface HandoffStatusIndex {
  mergeThreads: ReadonlySet<string>;
  decisionThreads: ReadonlySet<string>;
  mergePrUrls: ReadonlySet<string>;
  rowsByPrUrl: ReadonlyMap<string, FactoryRow>;
}

/**
 * Pre-indexes open decision cards and board rows in O(T + R) so resolving live
 * status for H handoffs runs in O(H + T + R) instead of O(H × (T + R)).
 */
export function buildHandoffStatusIndex(
  cards: readonly ThreadTodo[] | undefined,
  rows: readonly FactoryRow[],
): HandoffStatusIndex {
  const mergeThreads = new Set<string>();
  const decisionThreads = new Set<string>();
  const mergePrUrls = new Set<string>();
  if (cards) {
    for (const card of cards) {
      const ref = threadTodoUrl(card);
      if (!ref) continue;
      if (card.action?.type === "merge_pull_request") {
        mergeThreads.add(ref);
        const key = prUrlKey(card.action.pullRequest);
        if (key) mergePrUrls.add(key);
      } else if (card.action?.type !== "start_thread") {
        decisionThreads.add(ref);
      }
    }
  }
  const rowsByPrUrl = new Map<string, FactoryRow>();
  for (const row of rows) {
    const key = prUrlKey(row.pr?.url);
    if (key && !rowsByPrUrl.has(key)) rowsByPrUrl.set(key, row);
  }
  return { mergeThreads, decisionThreads, mergePrUrls, rowsByPrUrl };
}

export function handoffLiveStatus(
  item: FactoryHandoff,
  index: HandoffStatusIndex,
): { label: string; tone: "success" | "warning" | "accent" | "info" | "neutral" } {
  const prKey = prUrlKey(item.prUrl);
  if (prKey ? index.mergePrUrls.has(prKey) : index.mergeThreads.has(item.threadRef)) {
    return { label: "Ready for merge", tone: "success" };
  }
  if (index.decisionThreads.has(item.threadRef)) {
    return { label: item.kind === "brief" ? "Spec ready to review" : "Needs decision", tone: "warning" };
  }
  if (prKey) {
    const row = index.rowsByPrUrl.get(prKey);
    if (row?.pr?.lifecycle === "merged") return { label: "Merged", tone: "success" };
    if (row?.pr?.localState?.agentRunning || row?.linkedThread?.running || row?.run?.status === "active") {
      const remoteRunning = row?.pr?.localState?.threads.find((thread) => thread.running && thread.instanceId);
      if (remoteRunning && !row?.pr?.localState?.threads.some((thread) => thread.running && !thread.instanceId)) {
        return { label: `Running on ${remoteRunning.instanceLabel ?? remoteRunning.instanceId}`, tone: "accent" };
      }
      return { label: "Agent running", tone: "accent" };
    }
  }
  switch (item.delivery) {
    case "attention": return { label: "Needs attention", tone: "warning" };
    case "new_worktree": return { label: "Started in worktree", tone: "info" };
    case "queued": return { label: "Queued in thread", tone: "info" };
    case "started": return { label: "Started in thread", tone: "info" };
    default: return { label: "Sent to thread", tone: "neutral" };
  }
}

export interface DerivedMorningHandoff {
  key: string;
  kind: "pr" | "brief" | "policy";
  number: number;
  title: string;
  threadRef: string;
  prUrl?: string;
  instanceId?: string;
  hostLabel?: string;
  stale?: boolean;
  hasFeedback?: boolean;
  timestamp?: number;
  status: { label: string; tone: "success" | "warning" | "accent" | "info" | "neutral" };
  source: "federated_thread" | "todo" | "optimistic";
}

/**
 * Derives cross-host in-flight morning work primarily from federated/local
 * active PR threads and open to-do cards, keeping local `localStorage`
 * handoffs solely as an immediate optimistic overlay. Runs in O(H + T + R)
 * with zero SQLite writes.
 */
export function deriveCrossHostMorningHandoffs(params: {
  rows: readonly FactoryRow[];
  cards: readonly ThreadTodo[] | undefined;
  optimisticHandoffs: readonly FactoryHandoff[];
  statusIndex: HandoffStatusIndex;
  peerLabels?: ReadonlyMap<string, string>;
  disconnectedInstanceIds?: ReadonlySet<string>;
}): DerivedMorningHandoff[] {
  const { rows, cards, optimisticHandoffs, statusIndex, peerLabels, disconnectedInstanceIds } = params;
  const optimisticByPr = new Map<string, FactoryHandoff>();
  const optimisticByThread = new Map<string, FactoryHandoff>();
  for (const item of optimisticHandoffs) {
    const key = prUrlKey(item.prUrl);
    if (key && !optimisticByPr.has(key)) optimisticByPr.set(key, item);
    if (!optimisticByThread.has(item.threadRef)) optimisticByThread.set(item.threadRef, item);
  }

  const seenPrKeys = new Set<string>();
  const seenThreadRefs = new Set<string>();
  const derived: DerivedMorningHandoff[] = [];

  // Primary source 1: active or federated PR-linked threads observed on the board.
  for (const row of rows) {
    const pr = row.pr;
    if (!pr || pr.lifecycle !== "open") continue;
    const prKey = prUrlKey(pr.url);
    if (!prKey || seenPrKeys.has(prKey)) continue;
    const threads = pr.localState?.threads ?? [];
    const primaryThread = threads.find((thread) => thread.running)
      ?? threads.find((thread) => Boolean(thread.instanceId))
      ?? (threads.length > 0 && (pr.localState?.agentRunning || optimisticByPr.has(prKey)) ? threads[0] : undefined);
    if (!primaryThread) continue;

    seenPrKeys.add(prKey);
    seenThreadRefs.add(primaryThread.threadRef);
    const optimistic = optimisticByPr.get(prKey) ?? optimisticByThread.get(primaryThread.threadRef);
    const instanceId = primaryThread.instanceId;
    const hostLabel = instanceId
      ? (primaryThread.instanceLabel ?? peerLabels?.get(instanceId) ?? instanceId)
      : undefined;
    const stale = Boolean(
      isFactoryThreadOffline(primaryThread)
      || (instanceId && disconnectedInstanceIds?.has(instanceId)),
    );
    const status = statusIndex.mergePrUrls.has(prKey)
      ? { label: "Ready for merge", tone: "success" as const }
      : statusIndex.decisionThreads.has(primaryThread.threadRef)
        ? { label: "Needs decision", tone: "warning" as const }
        : stale
          ? { label: `${hostLabel ?? "Peer"} offline`, tone: "warning" as const }
          : primaryThread.running
            ? { label: hostLabel ? `Running on ${hostLabel}` : "Agent running", tone: "accent" as const }
            : primaryThread.settled
              ? { label: "Settled", tone: "neutral" as const }
              : primaryThread.snoozed
                ? { label: "Snoozed", tone: "neutral" as const }
                : { label: hostLabel ? `Active on ${hostLabel}` : "Active in thread", tone: "info" as const };

    derived.push({
      key: `pr:${prKey}`,
      kind: "pr",
      number: pr.number,
      title: pr.title || optimistic?.title || `PR #${pr.number}`,
      threadRef: primaryThread.threadRef,
      prUrl: pr.url,
      ...(instanceId ? { instanceId } : {}),
      ...(hostLabel ? { hostLabel } : {}),
      ...(stale ? { stale: true } : {}),
      ...(optimistic?.hasFeedback ? { hasFeedback: true } : {}),
      ...(pr.activity?.updatedAt ?? optimistic?.acceptedAt ? { timestamp: pr.activity?.updatedAt ?? optimistic?.acceptedAt } : {}),
      status,
      source: "federated_thread",
    });
  }

  // Primary source 2: open federated merge/decision cards (and local PR merge cards)
  // so cross-host in-flight morning work is visible even when localStorage is empty,
  // without duplicating purely local reminder cards already listed directly above.
  for (const card of cards ?? []) {
    if (card.action?.type === "start_thread") continue;
    const instanceId = card.federationTarget?.scope === "remote" ? card.federationTarget.instanceId : undefined;
    const cardPrUrl = card.action?.type === "merge_pull_request" ? card.action.pullRequest : undefined;
    if (!instanceId && !cardPrUrl) continue;
    const threadRef = threadTodoUrl(card);
    if (!threadRef) continue;
    const prKey = prUrlKey(cardPrUrl);
    if ((prKey && seenPrKeys.has(prKey)) || seenThreadRefs.has(threadRef)) continue;
    if (prKey) seenPrKeys.add(prKey);
    seenThreadRefs.add(threadRef);
    const optimistic = (prKey ? optimisticByPr.get(prKey) : undefined) ?? optimisticByThread.get(threadRef);
    const hostLabel = instanceId ? (peerLabels?.get(instanceId) ?? instanceId) : undefined;
    const stale = Boolean(instanceId && disconnectedInstanceIds?.has(instanceId));
    const prNumMatch = cardPrUrl ? PR_NUMBER_IN_URL.exec(cardPrUrl) : null;
    const prNumber = prNumMatch ? Number(prNumMatch[1]) : (optimistic?.number ?? 0);
    const kind: DerivedMorningHandoff["kind"] = prNumber > 0
      ? "pr"
      : (optimistic?.kind ?? "brief");
    const rowTitle = prKey ? statusIndex.rowsByPrUrl.get(prKey)?.pr?.title : undefined;
    derived.push({
      key: prKey ? `pr:${prKey}` : `todo:${threadRef}`,
      kind,
      number: prNumber,
      title: rowTitle || optimistic?.title || card.threadTitle?.trim() || (prNumber > 0 ? `PR #${prNumber}` : card.title),
      threadRef,
      ...(cardPrUrl ? { prUrl: cardPrUrl } : {}),
      ...(instanceId ? { instanceId } : {}),
      ...(hostLabel ? { hostLabel } : {}),
      ...(stale ? { stale: true } : {}),
      ...(optimistic?.hasFeedback ? { hasFeedback: true } : {}),
      timestamp: card.updatedAt || optimistic?.acceptedAt,
      status: card.action?.type === "merge_pull_request"
        ? { label: "Ready for merge", tone: "success" }
        : { label: kind === "brief" ? "Spec ready to review" : "Needs decision", tone: "warning" },
      source: "todo",
    });
  }

  // Optimistic local overlay: surface freshly dispatched work until observed by owner/federation.
  for (const item of optimisticHandoffs) {
    const isBriefOrPolicy = item.kind === "brief" || item.kind === "policy";
    const prKey = prUrlKey(item.prUrl);
    if (isBriefOrPolicy ? seenThreadRefs.has(item.threadRef) : (prKey && seenPrKeys.has(prKey))) continue;
    if (prKey) seenPrKeys.add(prKey);
    seenThreadRefs.add(item.threadRef);
    const hostLabel = item.instanceId
      ? (item.instanceLabel ?? peerLabels?.get(item.instanceId) ?? item.instanceId)
      : undefined;
    const stale = Boolean(item.instanceId && disconnectedInstanceIds?.has(item.instanceId));
    derived.push({
      key: isBriefOrPolicy ? `${item.kind}:${item.threadRef}` : `pr:${prKey}`,
      kind: item.kind ?? "pr",
      number: item.number,
      title: item.title || (item.kind === "brief" ? "Project specification" : item.kind === "policy" ? "Enable Factory semi-auto policy" : `PR #${item.number}`),
      threadRef: item.threadRef,
      ...(item.prUrl ? { prUrl: item.prUrl } : {}),
      ...(item.instanceId ? { instanceId: item.instanceId } : {}),
      ...(hostLabel ? { hostLabel } : {}),
      ...(stale ? { stale: true } : {}),
      ...(item.hasFeedback ? { hasFeedback: true } : {}),
      timestamp: item.acceptedAt,
      status: handoffLiveStatus(item, statusIndex),
      source: "optimistic",
    });
  }

  return derived;
}
