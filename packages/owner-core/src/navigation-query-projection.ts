import { threadContextWindowReading } from "@pwragent/shared/thread-context-window";
import { sortSubthreadSummaries } from "@pwragent/shared/subthreads";
import { threadProviderIdentity } from "@pwragent/shared/provider-picker";
import { createHash } from "node:crypto";
import { homedir } from "node:os";
import { isDeepStrictEqual } from "node:util";
import type {
  AppServerBackendKind,
  LinkedDirectorySummary,
} from "@pwragent/shared/contracts/normalized-app-server";
import type {
  NavigationAttentionScope,
  NavigationCounts,
  NavigationGitStateCounts,
  NavigationReactionFacet,
  NavigationStarMapFacetCounts,
  NavigationDirectorySummary,
  NavigationDirectoryRow,
  NavigationDirectoryGitStatus,
  NavigationDirectoryGitProof,
  NavigationDirectoryGitRevisions,
  NavigationIdentity,
  NavigationQuery,
  NavigationQueryCoverage,
  NavigationQueryEntry,
  NavigationQueryPage,
  NavigationModelInventoryRow,
  NavigationQueryRequest,
  NavigationRow,
  NavigationRowHomeProject,
  NavigationThreadSummary,
  NavigationMetadataDependencies,
  PrSummary,
} from "@pwragent/shared/contracts/navigation";
import type { NavigationStarMapSignals } from "@pwragent/shared/navigation-star-map-filters";
import { STACK_UNSETTLED_REASONS } from "@pwragent/shared/stacks/stack-automation";
import {
  MAX_COMPACT_STACK_MEMBERSHIPS,
  MAX_GITHUB_STACK_OPEN_BELOW,
  readCompactStackMemberships,
  type StackSummary,
} from "@pwragent/shared/stacks/stack-status";
import {
  buildThreadIdentityKey,
  isAppServerBackendKind,
  isNavigationThreadRunning,
  isThreadLinkNavigationQuery,
  NAVIGATION_QUERY_MAX_PAGE_ROWS,
  buildPullRequestStatusKey,
  navigationThreadInAttentionScope,
  navigationThreadQueueHeld,
} from "@pwragent/shared/contracts/navigation";
import {
  earliestNextSnoozeWakeAt,
  isNavigationThreadInAttention,
  isThreadSnoozed,
} from "@pwragent/shared/contracts/thread-snooze";
import { federatedThreadIdentityKey } from "@pwragent/shared/contracts/federation";
import { comparePinnedThreads } from "@pwragent/shared/thread-pins";
import {
  comparePullRequestStack,
  pullRequestRollupPriority,
  resolveLifecycleState,
} from "@pwragent/shared/pull-request-rollup";
import {
  canonicalizeNavigationPath,
  classifyDirectory,
  directoryIncludesCheckout,
  formatDirectoryDisplayLabel,
  SCRATCH_WORKSPACE_LABEL,
} from "@pwragent/shared/directory-navigation";
import { potentialRemoteCheckoutHomes } from "@pwragent/shared/federation-project-match";
import {
  countNavigationStarMapFacets,
  passesNavigationStarMapFilters,
} from "@pwragent/shared/navigation-star-map-filters";
import {
  countNavigationReactionFacets,
  normalizeNavigationReactionFilter,
  passesNavigationReactionFilter,
} from "@pwragent/shared/navigation-reaction-filter";
import {
  addNavigationThreadGitCounts,
  addNavigationThreadStateCounts,
  normalizeNavigationThreadFilter,
  passesNavigationThreadFilter,
  type NavigationThreadStateSignals,
} from "@pwragent/shared/navigation-thread-filter";
import { effectiveUnpushedCommitCount } from "@pwragent/shared/landed-pull-request";
import { rankDirectoryMentionMatches } from "@pwragent/shared/directory-mention-match";
import { rankThreadJumpMatches } from "@pwragent/shared/thread-jump-match";
import { textMatchesJumpQuery } from "@pwragent/shared/jump-search-text";
import { navigationWorkingStatePath } from "@pwragent/shared/navigation-query-events";
import { DIRECTORY_GIT_PROOF_MAX_KEYS, DIRECTORY_GIT_PROOF_MAX_KEY_LENGTH,
  NAVIGATION_METADATA_DEPENDENCY_MAX_KEYS, readNavigationMetadataDependencies } from "@pwragent/shared/navigation-metadata-dependencies";
import {
  navigationAttentionIdentity,
  type NavigationAttentionOrder,
  type NavigationAttentionRowEdit,
} from "./navigation-attention-order";
import { attentionPageKey, NavigationAttentionPageRows, type AttentionGitInputs, type AttentionPageRow } from "./navigation-attention-page";

const MAX_ROW_NESTED_RECORDS = 16;

export type NavigationQueryMaterialization = {
  coverage: NavigationQueryCoverage;
  counts: NavigationCounts;
  collectionSize?: number;
  directoryMatch?: NavigationQueryPage["directoryMatch"];
  selectionDirectory?: NavigationDirectoryRow;
  metadataDependencies?: NavigationMetadataDependencies;
  facets?: NavigationStarMapFacetCounts;
  attentionReactionFacets?: NavigationReactionFacet[];
  lensReactionFacets?: NavigationReactionFacet[];
  directories: NavigationDirectoryRow[];
  collectionKind?: "directories";
  entries: NavigationQueryEntry[];
  /** Entry positions whose owner attachments are read on demand. */
  pullRequestPositions?: number[];
  modelGroups?: NavigationModelInventoryRow[];
  queryKey: string;
};

/** Complete compact owner inventory used to answer bounded queries. */
export type NavigationQueryIndex = {
  /** Exact stack detail, stored once per owner inventory. */
  stacks?: StackSummary[];
  /** Extra stacks visible through attached PRs without layer ownership, before preview limits. */
  displayStackKeys?: Record<string, string[]>;
  localInstanceId?: string;
  coverage?: NavigationQueryCoverage;
  directories: NavigationDirectorySummary[];
  /** Verified case spellings of local directories, keyed by the visible project key. */
  directoryCaseAliases?: Record<string, string[]>;
  /** Worktree directory keys folded into each primary project. */
  worktreeProjectAliases?: Record<string, string[]>;
  /** The checkout supplying fallback repository identity for a synthesized parent project. */
  worktreeRepositorySources?: Record<string, { key: string; repositoryRevision?: string }>;
  threads: NavigationThreadSummary[];
  inputRequestThreadKeys?: ReadonlySet<string>;
  /** Local threads waiting on an approval (command, file change, review, or MCP empty-form approval). */
  approvalRequestThreadKeys?: ReadonlySet<string>;
  /** Local threads waiting on structured input (questionnaires or MCP form/URL elicitations). */
  userInputRequestThreadKeys?: ReadonlySet<string>;
  /** Local threads with an open async operator question. */
  openQuestionThreadKeys?: ReadonlySet<string>;
  /** The observation clock value taken when this index's listing began. */
  observedAt?: number;
  /** Wall-clock ms (`Date.now()`) at which Snooze wake times are evaluated. */
  evaluatedAt?: number;
};

type ProjectionIndex = {
  filedThreads: Set<string>;
  filedChildren: Map<string, number>;
  filedViewerChildren: Map<string, number>;
  threadsByIdentity: Map<string, NavigationThreadSummary>;
  threadsByLegacyKey: Map<string, NavigationThreadSummary>;
  /** Local-only (`!thread.federation`) legacy key → position in `index.threads`, for O(1) signal-key deltas. */
  localPositionByLegacyKey: Map<string, number>;
  parentCandidates: Map<string, NavigationThreadSummary[]>;
  repositories: ReturnType<typeof repositoryIdentitiesByPath>;
  directoryPositionsByPath: ReadonlyMap<string, readonly number[]>;
  mountedDirectoryKeys: ReadonlySet<string>;
  checkoutProjects: ReadonlyMap<string, NavigationDirectorySummary>;
  workspaceProjects: ReadonlyMap<string, NavigationDirectorySummary>;
  childCountByParent: Map<string, number>;
  viewerChildCountByParent: Map<string, number>;
};

type ChildCounts = Pick<ProjectionIndex, "childCountByParent" | "viewerChildCountByParent">;
type ScopedTrayProjection = {
  members: ReadonlySet<NavigationThreadSummary>;
  counts: ChildCounts;
  descriptor: NavigationDirectoryRow;
  dependencyKeys?: string[];
  detachedSettled: ReadonlySet<NavigationThreadSummary>;
  settledChildCounts: ReadonlyMap<string, number>;
  detachedSnoozed: ReadonlySet<NavigationThreadSummary>;
  snoozedChildCounts: ReadonlyMap<string, number>;
};
const EMPTY_DETACHED_SETTLED: ReadonlySet<NavigationThreadSummary> = new Set();
const EMPTY_SETTLED_CHILD_COUNTS: ReadonlyMap<string, number> = new Map();
const EMPTY_DETACHED_SNOOZED: ReadonlySet<NavigationThreadSummary> = new Set();
const EMPTY_SNOOZED_CHILD_COUNTS: ReadonlyMap<string, number> = new Map();
type SiblingBucket = {
  keys: string[];
  nativePositions?: Map<string, number>;
};
type TrayProjection = {
  childrenByParent: ReadonlyMap<string, SiblingBucket>;
  indexBytes: number;
  directories: WeakMap<NavigationDirectorySummary, ScopedTrayProjection>;
  bytes: number;
};
const MAX_TRAY_PROJECTION_BYTES = 1024 * 1024;

export type NavigationProjectionWork = (stage: "index" | "children" | "tray-index" | "tray-candidates", threads: number) => void;
export type NavigationDirectoryActivity = Pick<NavigationDirectorySummary, "latestUpdatedAt" | "needsAttentionCount">;

type SnapshotShell = Omit<
  NavigationQueryIndex,
  "threads" | "directories" | "stacks"
  | "inputRequestThreadKeys" | "approvalRequestThreadKeys" | "userInputRequestThreadKeys"
  | "openQuestionThreadKeys" | "observedAt" | "evaluatedAt"
>;
type CertifiedSnapshot = {
  token: symbol;
  lensOrder: symbol;
  shell: SnapshotShell;
  sharedThreads: readonly NavigationThreadSummary[];
  rowOwners?: readonly string[];
  acceleration: { projection?: ProjectionIndex };
  trays?: TrayProjection;
  trayBudget?: number;
  bytes: number;
  counts?: NavigationCounts;
  attentionDelta?: NavigationAttentionDelta;
  onWork?: NavigationProjectionWork;
};

type NavigationAttentionDelta = {
  from: symbol;
  rows: ReadonlyMap<string, NavigationAttentionRowEdit>;
};

/** Only immediate, structurally stable successors certify a sparse Attention read. */
export function navigationAttentionDelta(index: NavigationQueryIndex): NavigationAttentionDelta | undefined {
  return snapshots.get(index)?.attentionDelta;
}

// Only detached, deeply frozen snapshots enter this table. A mutable provider
// array (or a caller reusing its index object after a mutation) never does.
// The existing index pool owns their lifetime; this is not another index pool.
const snapshots = new WeakMap<NavigationQueryIndex, CertifiedSnapshot>();
const certifiedCollections = new WeakSet<readonly unknown[]>();
const certifiedRows = new WeakSet<object>();
const SNAPSHOT_SET_READ_METHODS = new Set([
  "has", "keys", "values", "entries", "union", "intersection",
  "difference", "symmetricDifference", "isSubsetOf", "isSupersetOf", "isDisjointFrom",
]);

function freezeSnapshot(value: unknown): boolean {
  if (value && typeof value === "object") {
    const prototype: unknown = Object.getPrototypeOf(value);
    // Freezing a Date, Map or typed array does not freeze its backing data.
    // Compact inventories are JSON records; unfamiliar backing uses the
    // ordinary uncached projection rather than receiving certification.
    if (!Array.isArray(value) && prototype !== Object.prototype && prototype !== null) return false;
    for (const child of Object.values(value)) if (!freezeSnapshot(child)) return false;
    Object.freeze(value);
  }
  return true;
}

function detachSnapshotRows<T extends object>(rows: T[], key: (row: T) => string, previous?: T[]): T[] | undefined {
  if (certifiedCollections.has(rows)) return rows;
  const changed: T[] = [];
  let previousByKey: Map<string, T> | undefined;
  const detached = rows.map((row, i) => {
    if (certifiedRows.has(row)) return row;
    let prior = previous?.[i];
    if (previous && (!prior || key(row) !== key(prior))) {
      // Provider ordering can move one updated row across the whole list.
      previousByKey ??= new Map(previous.map((item) => [key(item), item]));
      prior = previousByKey.get(key(row));
    }
    if (prior && isDeepStrictEqual(row, prior)) return prior;
    changed.push(row);
    return undefined;
  });
  if (previous && previous.length === rows.length && detached.every((row, i) => row === previous[i])) {
    return previous;
  }
  const copies = changed.length ? structuredClone(changed) : changed;
  if (!freezeSnapshot(copies)) return undefined;
  let position = 0;
  const result = detached.map((row) => row ?? copies[position++]!);
  for (const row of copies) if (row && typeof row === "object") certifiedRows.add(row);
  certifiedCollections.add(result);
  Object.freeze(result);
  return result;
}

function setsEqual(left: ReadonlySet<string> | undefined, right: ReadonlySet<string> | undefined): boolean {
  if (left === right) return true;
  if ((left?.size ?? 0) !== (right?.size ?? 0)) return false;
  if (!left || !right) return true;
  for (const value of left) {
    if (!right.has(value)) return false;
  }
  return true;
}

function collectChangedKeys(
  before: ReadonlySet<string> | undefined,
  after: ReadonlySet<string> | undefined,
  changed: Set<string>,
): void {
  if (before === after) return;
  if (before) {
    for (const key of before) {
      if (!after?.has(key)) changed.add(key);
    }
  }
  if (after) {
    for (const key of after) {
      if (!before?.has(key)) changed.add(key);
    }
  }
}

function detachSnapshotKeys(source: ReadonlySet<string>): ReadonlySet<string> {
  // Freezing a Set leaves add/delete available. Bind only the read methods
  // to the private backing and keep forEach from exposing that backing.
  const keys = new Set(source);
  const readers = new Map<PropertyKey, unknown>();
  const readonlyKeys = Object.freeze(new Proxy(keys, {
    get(target, property, receiver) {
      if (property === "size") return target.size;
      if (property === "add" || property === "delete" || property === "clear") {
        return () => { throw new TypeError("Navigation snapshot membership is immutable."); };
      }
      if (property === "forEach") return (callback: (value: string, key: string, set: ReadonlySet<string>) => void, thisArg?: unknown) => {
        target.forEach((key) => callback.call(thisArg, key, key, readonlyKeys));
      };
      if (property === Symbol.iterator || SNAPSHOT_SET_READ_METHODS.has(String(property))) {
        if (readers.has(property)) return readers.get(property);
        const method = Reflect.get(target, property, target) as unknown;
        const reader: unknown = typeof method === "function" ? method.bind(target) : method;
        readers.set(property, reader);
        return reader;
      }
      return Reflect.get(target, property, receiver);
    },
  }));
  return readonlyKeys;
}

/** A detached immutable inventory, admitted under the index pool's byte budget. */
export function createNavigationQuerySnapshot(index: NavigationQueryIndex, onWork?: NavigationProjectionWork,
  owner?: NavigationQueryIndex, previous?: NavigationQueryIndex): NavigationQueryIndex {
  if (snapshots.has(index)) return index;
  // The previous inventory is a comparison candidate only. The caller has
  // already observed fresh inputs and still supplies the new observation.
  const prior = previous && snapshots.get(previous);
  const owned = owner && snapshots.get(owner);
  const {
    observedAt,
    evaluatedAt,
    inputRequestThreadKeys,
    approvalRequestThreadKeys,
    userInputRequestThreadKeys,
    openQuestionThreadKeys,
    threads,
    directories,
    stacks,
    ...json
  } = index;
  const detachedThreads = detachSnapshotRows(threads, (row) => row.id, prior && previous?.threads);
  const detachedDirectories = detachSnapshotRows(directories, (row) => row.key, prior && previous?.directories);
  const detachedStacks = stacks && detachSnapshotRows(stacks, (row) => row.key, prior && previous?.stacks);
  if (!detachedThreads || !detachedDirectories || (stacks && !detachedStacks)) return index;
  const earlierShell = prior?.shell ?? owned?.shell;
  const shell = earlierShell && isDeepStrictEqual(json, earlierShell) ? earlierShell : structuredClone(json);
  if (shell !== earlierShell && !freezeSnapshot(shell)) return index;
  const copy: NavigationQueryIndex = { ...shell, threads: detachedThreads, directories: detachedDirectories,
    ...("stacks" in index ? { stacks: detachedStacks } : {}),
    ...("observedAt" in index ? { observedAt } : {}),
    ...("evaluatedAt" in index ? { evaluatedAt } : {}),
  };
  const earlierKeys = prior ? previous?.inputRequestThreadKeys : owned ? owner?.inputRequestThreadKeys : undefined;
  if (earlierKeys && inputRequestThreadKeys && setsEqual(inputRequestThreadKeys, earlierKeys)) {
    copy.inputRequestThreadKeys = earlierKeys;
  } else if (inputRequestThreadKeys) {
    copy.inputRequestThreadKeys = detachSnapshotKeys(inputRequestThreadKeys);
  }
  const earlierApprovalKeys = prior ? previous?.approvalRequestThreadKeys : owned ? owner?.approvalRequestThreadKeys : undefined;
  if (earlierApprovalKeys && approvalRequestThreadKeys && setsEqual(approvalRequestThreadKeys, earlierApprovalKeys)) {
    copy.approvalRequestThreadKeys = earlierApprovalKeys;
  } else if (approvalRequestThreadKeys) {
    copy.approvalRequestThreadKeys = detachSnapshotKeys(approvalRequestThreadKeys);
  }
  const earlierUserInputKeys = prior ? previous?.userInputRequestThreadKeys : owned ? owner?.userInputRequestThreadKeys : undefined;
  if (earlierUserInputKeys && userInputRequestThreadKeys && setsEqual(userInputRequestThreadKeys, earlierUserInputKeys)) {
    copy.userInputRequestThreadKeys = earlierUserInputKeys;
  } else if (userInputRequestThreadKeys) {
    copy.userInputRequestThreadKeys = detachSnapshotKeys(userInputRequestThreadKeys);
  }
  const earlierQuestionKeys = prior ? previous?.openQuestionThreadKeys : owned ? owner?.openQuestionThreadKeys : undefined;
  if (earlierQuestionKeys && openQuestionThreadKeys && setsEqual(openQuestionThreadKeys, earlierQuestionKeys)) {
    copy.openQuestionThreadKeys = earlierQuestionKeys;
  } else if (openQuestionThreadKeys) {
    copy.openQuestionThreadKeys = detachSnapshotKeys(openQuestionThreadKeys);
  }
  Object.freeze(copy);
  const sameInventory = prior && shell === prior.shell && copy.threads === previous?.threads
    && copy.directories === previous.directories && copy.stacks === previous.stacks
    && copy.inputRequestThreadKeys === previous.inputRequestThreadKeys
    && copy.approvalRequestThreadKeys === previous.approvalRequestThreadKeys
    && copy.userInputRequestThreadKeys === previous.userInputRequestThreadKeys
    && copy.openQuestionThreadKeys === previous.openQuestionThreadKeys
    && copy.evaluatedAt === previous.evaluatedAt;
  const prepared = sameInventory ? prior : undefined;
  // JSON size is the pool's existing inventory charge. Charge auxiliary maps
  // conservatively as well: references/buckets plus UTF-16 identity/path keys.
  const acceleration = prepared?.acceleration.projection ? prepared.acceleration : { projection: buildProjectionIndex(copy, onWork) };
  const projection = acceleration.projection!;
  let bytes = prepared?.bytes ?? 0;
  if (!bytes) {
    bytes = 1_024 + 512 * copy.threads.length + 256 * copy.directories.length;
    for (const map of Object.values(projection)) for (const key of map.keys()) bytes += 2 * key.length;
  }
  // Off-page rows and foreign parents are dependencies too. Keep the proof
  // optional and bounded even when the viewer has links across a large fleet.
  const rowOwners = prepared ? prepared.rowOwners : snapshotRowOwners(copy);
  // Viewer pins can share the owner's exactly identical immutable prefix.
  // An altered stack row starts its own charge.
  const prefix = owned?.sharedThreads;
  const shared = prefix && prefix.length <= copy.threads.length
    && prefix.every((row, position) => row === copy.threads[position]) ? prefix : copy.threads;
  const token = prepared?.token ?? Symbol("navigation-index");
  const priorRows = prior?.acceleration.projection?.threadsByIdentity;
  const reuseOrder = prior?.trays && priorRows && previous?.localInstanceId === copy.localInstanceId
    && (copy.threads === previous?.threads || (priorRows.size === copy.threads.length
      && projection.threadsByIdentity.size === priorRows.size && copy.threads.every((row) => {
        const old = priorRows.get(threadKey(row));
        return old && sameSiblingInputs(old, row);
      })));
  snapshots.set(copy, { shell, sharedThreads: shared, rowOwners, token, lensOrder: prepared?.lensOrder ?? token,
    trays: reuseOrder ? carryTrayOrder(prior.trays) : undefined,
    acceleration, bytes, onWork, counts: prepared?.counts });
  return copy;
}

function patchSnapshotCollection<T extends object>(source: T[], replacements: ReadonlyMap<number, T>): T[] {
  if (!replacements.size) return source;
  const result = source.slice();
  const values = [...replacements.values()];
  const rows = values.every((row) => certifiedRows.has(row)) ? values : structuredClone(values);
  const certified = certifiedCollections.has(source) && freezeSnapshot(rows);
  let i = 0;
  for (const position of replacements.keys()) {
    const row = rows[i++]!;
    result[position] = row;
    if (certified) certifiedRows.add(row);
  }
  if (certified) {
    Object.freeze(result);
    certifiedCollections.add(result);
  }
  return result;
}

function patchDirectoryActivity(source: NavigationDirectorySummary[], changes: ReadonlyMap<number, NavigationDirectoryActivity>): NavigationDirectorySummary[] {
  if (!changes.size) return source;
  const directories = source.slice();
  const certified = certifiedCollections.has(source);
  for (const [position, { latestUpdatedAt, needsAttentionCount }] of changes) {
    // Only scalars change. All nested values still belong to the old snapshot.
    const directory = { ...source[position]!, latestUpdatedAt, needsAttentionCount };
    directories[position] = directory;
    if (certified) certifiedRows.add(Object.freeze(directory));
  }
  if (certified) certifiedCollections.add(Object.freeze(directories));
  return directories;
}

/** Publish one local membership edit with settled directory geometry. The
 * caller excludes rows whose identity can change another thread's parent,
 * plus checkout and workspace membership that needs its own projection. */
export function replaceNavigationQueryMember(index: NavigationQueryIndex, member: NavigationThreadSummary,
  removedAt: number | undefined, directory: { position: number; row: NavigationDirectorySummary } | undefined,
  inputRequestThreadKeys: ReadonlySet<string>, observedAt: number,
  openQuestionThreadKeys?: ReadonlySet<string>,
  requestKindKeys?: {
    approvalRequestThreadKeys?: ReadonlySet<string>;
    userInputRequestThreadKeys?: ReadonlySet<string>;
  }): NavigationQueryIndex {
  const previous = snapshots.get(index);
  const projection = previous?.acceleration.projection;
  const threads = index.threads.slice();
  const added = removedAt === undefined;
  if (added) threads.push(member);
  else threads.splice(removedAt, 1);
  const directories = directory ? patchSnapshotCollection(index.directories, new Map([[directory.position, directory.row]])) : index.directories;
  const nextQuestionKeysInput = openQuestionThreadKeys ?? index.openQuestionThreadKeys;
  const nextApprovalKeysInput = requestKindKeys?.approvalRequestThreadKeys ?? index.approvalRequestThreadKeys;
  const nextUserInputKeysInput = requestKindKeys?.userInputRequestThreadKeys ?? index.userInputRequestThreadKeys;
  if (!previous || !projection || !certifiedCollections.has(index.threads) || !certifiedCollections.has(directories)) {
    return createNavigationQuerySnapshot({
      ...index, threads, directories, inputRequestThreadKeys,
      ...(nextApprovalKeysInput !== undefined ? { approvalRequestThreadKeys: nextApprovalKeysInput } : {}),
      ...(nextUserInputKeysInput !== undefined ? { userInputRequestThreadKeys: nextUserInputKeysInput } : {}),
      ...(nextQuestionKeysInput !== undefined ? { openQuestionThreadKeys: nextQuestionKeysInput } : {}),
      observedAt,
    }, undefined, undefined, index);
  }
  let row = added ? member : index.threads[removedAt]!;
  if (added) {
    row = structuredClone(member);
    if (!freezeSnapshot(row)) {
      return createNavigationQuerySnapshot({
        ...index, threads, directories, inputRequestThreadKeys,
        ...(nextApprovalKeysInput !== undefined ? { approvalRequestThreadKeys: nextApprovalKeysInput } : {}),
        ...(nextUserInputKeysInput !== undefined ? { userInputRequestThreadKeys: nextUserInputKeysInput } : {}),
        ...(nextQuestionKeysInput !== undefined ? { openQuestionThreadKeys: nextQuestionKeysInput } : {}),
        observedAt,
      });
    }
    certifiedRows.add(row);
    threads[threads.length - 1] = row;
  }
  certifiedCollections.add(Object.freeze(threads));
  const counts = { ...(previous.counts ?? countsForThreads(index.threads, { index, inSettled: sidebarSettledResolver(projection) })) };
  const sameKeys = setsEqual(inputRequestThreadKeys, index.inputRequestThreadKeys);
  const sameApprovalKeys = requestKindKeys?.approvalRequestThreadKeys === undefined
    || setsEqual(requestKindKeys.approvalRequestThreadKeys, index.approvalRequestThreadKeys);
  const sameUserInputKeys = requestKindKeys?.userInputRequestThreadKeys === undefined
    || setsEqual(requestKindKeys.userInputRequestThreadKeys, index.userInputRequestThreadKeys);
  const sameQuestionKeys = openQuestionThreadKeys === undefined
    || setsEqual(openQuestionThreadKeys, index.openQuestionThreadKeys);
  const nextIndexKeys = sameKeys ? index.inputRequestThreadKeys : detachSnapshotKeys(inputRequestThreadKeys);
  const nextApprovalKeys = sameApprovalKeys ? index.approvalRequestThreadKeys : detachSnapshotKeys(requestKindKeys!.approvalRequestThreadKeys!);
  const nextUserInputKeys = sameUserInputKeys ? index.userInputRequestThreadKeys : detachSnapshotKeys(requestKindKeys!.userInputRequestThreadKeys!);
  const nextQuestionKeys = sameQuestionKeys ? index.openQuestionThreadKeys : detachSnapshotKeys(openQuestionThreadKeys);
  const next = Object.freeze({
    ...index, threads, directories, observedAt,
    inputRequestThreadKeys: nextIndexKeys,
    ...(nextApprovalKeys !== undefined ? { approvalRequestThreadKeys: nextApprovalKeys } : {}),
    ...(nextUserInputKeys !== undefined ? { userInputRequestThreadKeys: nextUserInputKeys } : {}),
    ...(nextQuestionKeys !== undefined ? { openQuestionThreadKeys: nextQuestionKeys } : {}),
  });

  previous.acceleration.projection = undefined;
  previous.trays = undefined;
  const identity = threadKey(row);
  const legacyKey = buildThreadIdentityKey(row.source, row.id);
  const candidateKey = JSON.stringify([null, row.id]);
  const priorCandidates = projection.parentCandidates.get(candidateKey) ?? [];
  const candidates = added ? [...priorCandidates, row] : priorCandidates.filter((candidate) => candidate !== row);
  const candidateKeys = [candidateKey];
  if (index.localInstanceId) candidateKeys.push(JSON.stringify([index.localInstanceId, row.id]));
  const sign = added ? 1 : -1;
  let bytes = sign * (512 + 2 * (identity.length + legacyKey.length));
  for (const key of candidateKeys) {
    const existed = projection.parentCandidates.has(key);
    if (candidates.length) projection.parentCandidates.set(key, candidates);
    else projection.parentCandidates.delete(key);
    bytes += 2 * key.length * (Number(Boolean(candidates.length)) - Number(existed));
  }
  if (added) {
    projection.threadsByIdentity.set(identity, row);
    projection.threadsByLegacyKey.set(legacyKey, row);
    if (!row.federation) {
      projection.localPositionByLegacyKey.set(legacyKey, threads.length - 1);
      bytes += 2 * legacyKey.length;
    }
  } else {
    projection.threadsByIdentity.delete(identity);
    projection.threadsByLegacyKey.delete(legacyKey);
    if (!row.federation) {
      projection.localPositionByLegacyKey.delete(legacyKey);
      bytes -= 2 * legacyKey.length;
    }
    for (let position = removedAt; position < threads.length; position++) {
      const shifted = threads[position]!;
      if (!shifted.federation) {
        projection.localPositionByLegacyKey.set(buildThreadIdentityKey(shifted.source, shifted.id), position);
      }
    }
  }
  // Count an addition after filing it and a removal before dropping its filing.
  if (added && isolatedMemberIsFiled(row, directory?.row, next, projection)) {
    bytes += adjustFiledMember(projection, row, 1);
  }
  bytes += adjustThreadCounts(counts, projection, row, sign, added ? next : index);
  if (!added && projection.filedThreads.has(identity)) bytes += adjustFiledMember(projection, row, -1);
  const changedSignalKeys = new Set<string>();
  collectChangedKeys(index.inputRequestThreadKeys, nextIndexKeys, changedSignalKeys);
  collectChangedKeys(index.approvalRequestThreadKeys, nextApprovalKeys, changedSignalKeys);
  collectChangedKeys(index.userInputRequestThreadKeys, nextUserInputKeys, changedSignalKeys);
  collectChangedKeys(index.openQuestionThreadKeys, nextQuestionKeys, changedSignalKeys);
  for (const key of changedSignalKeys) {
    if (!row.federation && key === legacyKey) continue;
    const position = projection.localPositionByLegacyKey.get(key);
    if (position === undefined) continue;
    const other = threads[position]!;
    bytes += adjustThreadCounts(counts, projection, other, -1, index);
    bytes += adjustThreadCounts(counts, projection, other, 1, next);
  }
  const token = Symbol("navigation-index");
  snapshots.set(next, { ...previous, token, lensOrder: token, sharedThreads: threads, trays: undefined, acceleration: { projection },
    bytes: previous.bytes + bytes, counts: compactThreadCounts(counts), attentionDelta: undefined,
    rowOwners: row.parentThreadInstanceId ? snapshotRowOwners(next) : previous.rowOwners });
  return next;
}

function indexNow(index?: Pick<NavigationQueryIndex, "evaluatedAt">): number {
  return index?.evaluatedAt ?? Date.now();
}

function threadHasApprovalRequest(
  thread: NavigationThreadSummary,
  index?: Pick<NavigationQueryIndex, "approvalRequestThreadKeys">,
): boolean {
  return !thread.federation
    && (index?.approvalRequestThreadKeys?.has(buildThreadIdentityKey(thread.source, thread.id)) ?? false);
}

function threadHasUserInputRequest(
  thread: NavigationThreadSummary,
  index?: Pick<NavigationQueryIndex, "userInputRequestThreadKeys">,
): boolean {
  return !thread.federation
    && (index?.userInputRequestThreadKeys?.has(buildThreadIdentityKey(thread.source, thread.id)) ?? false);
}

function threadHasOpenQuestion(thread: NavigationThreadSummary, index?: Pick<NavigationQueryIndex, "openQuestionThreadKeys">): boolean {
  return thread.hasOpenQuestion === true
    || (!thread.federation && (index?.openQuestionThreadKeys?.has(buildThreadIdentityKey(thread.source, thread.id)) ?? false));
}

type AttentionCountIndexContext = Pick<
  NavigationQueryIndex,
  "evaluatedAt" | "inputRequestThreadKeys" | "approvalRequestThreadKeys" | "userInputRequestThreadKeys" | "openQuestionThreadKeys"
>;

function adjustThreadCounts(
  counts: NavigationCounts,
  projection: ProjectionIndex,
  member: NavigationThreadSummary,
  sign: number,
  index?: AttentionCountIndexContext,
): number {
  if (!isOrdinaryThread(member)) return 0;
  let bytes = 0;
  const parent = parentIdentity(member, projection.parentCandidates);
  if (parent) {
    const id = identityKey(parent);
    bytes += adjustChildCount(projection.childCountByParent, id, sign);
    if (parent.ownerInstanceId && navigationIdentity(member).ownerInstanceId !== parent.ownerInstanceId) {
      bytes += adjustChildCount(projection.viewerChildCountByParent, id, sign);
    }
  }
  const now = indexNow(index);
  const hasApproval = index ? threadHasApprovalRequest(member, index) : false;
  const hasInputRequest = index ? threadHasUserInputRequest(member, index) : false;
  const needsInput = (index ? threadNeedsInput(member, index) : false) || hasApproval || hasInputRequest;
  const hasOpenQuestion = threadHasOpenQuestion(member, index);
  const inAttention = !sidebarSettledResolver(projection)(member) && isNavigationThreadInAttention(member, { now, needsInput, hasOpenQuestion });
  const snoozed = isThreadSnoozed(member, now);
  const running = isActive(member);
  counts.total += sign;
  if (inAttention && running) {
    counts.active += sign;
    if (member.federation?.ref.target.scope === "remote") counts.activeRemote = (counts.activeRemote ?? 0) + sign;
  }
  if (member.inbox.inInbox && !snoozed) {
    counts.unread += sign;
  }
  if (inAttention && !running) {
    counts.review += sign;
  }
  if (inAttention) {
    const scopeOptions = { now, needsInput, hasApproval, hasInputRequest, hasOpenQuestion };
    if (navigationThreadInAttentionScope(member, "approval", scopeOptions)) {
      counts.approval = (counts.approval ?? 0) + sign;
    }
    if (navigationThreadInAttentionScope(member, "input", scopeOptions)) {
      counts.input = (counts.input ?? 0) + sign;
    }
    if (navigationThreadInAttentionScope(member, "question", scopeOptions)) {
      counts.question = (counts.question ?? 0) + sign;
    }
    if (navigationThreadInAttentionScope(member, "failed", scopeOptions)) {
      counts.failed = (counts.failed ?? 0) + sign;
    }
    if (navigationThreadInAttentionScope(member, "held", scopeOptions)) {
      counts.held = (counts.held ?? 0) + sign;
    }
    if (navigationThreadInAttentionScope(member, "delivery", scopeOptions)) {
      counts.delivery = (counts.delivery ?? 0) + sign;
    }
    if (navigationThreadInAttentionScope(member, "blocked", scopeOptions)) {
      counts.blocked = (counts.blocked ?? 0) + sign;
    }
    if (navigationThreadInAttentionScope(member, "waiting", scopeOptions)) {
      counts.waiting = (counts.waiting ?? 0) + sign;
    }
  }
  if (member.pinnedRank && !snoozed) counts.pinned = (counts.pinned ?? 0) + sign;
  return bytes;
}

/** Publish one immutable owner observation for a batch with stable membership and
 * directory geometry. Cursor readers can still use every map in the older observation. */
export function replaceNavigationQueryRows(index: NavigationQueryIndex, replacements: ReadonlyMap<number, NavigationThreadSummary>,
  inputRequestThreadKeys: ReadonlySet<string>, observedAt: number,
  directoryCounts: ReadonlyMap<number, NavigationDirectoryActivity>, evaluatedAt?: number,
  openQuestionThreadKeys?: ReadonlySet<string>,
  requestKindKeys?: {
    approvalRequestThreadKeys?: ReadonlySet<string>;
    userInputRequestThreadKeys?: ReadonlySet<string>;
  }): NavigationQueryIndex {
  const previous = snapshots.get(index);
  const prepared = previous?.acceleration.projection;
  const sameKeys = setsEqual(inputRequestThreadKeys, index.inputRequestThreadKeys);
  const sameApprovalKeys = requestKindKeys?.approvalRequestThreadKeys === undefined
    || setsEqual(requestKindKeys.approvalRequestThreadKeys, index.approvalRequestThreadKeys);
  const sameUserInputKeys = requestKindKeys?.userInputRequestThreadKeys === undefined
    || setsEqual(requestKindKeys.userInputRequestThreadKeys, index.userInputRequestThreadKeys);
  const sameQuestionKeys = openQuestionThreadKeys === undefined
    || setsEqual(openQuestionThreadKeys, index.openQuestionThreadKeys);
  const nextEvaluatedAt = evaluatedAt ?? index.evaluatedAt;
  const evaluatedAtAdvanced = nextEvaluatedAt !== undefined && nextEvaluatedAt !== index.evaluatedAt;
  if (!replacements.size && !directoryCounts.size && sameKeys && sameApprovalKeys && sameUserInputKeys && sameQuestionKeys && !evaluatedAtAdvanced) return index;
  const detached = patchSnapshotCollection(index.threads, replacements);
  const detachedDirectories = patchDirectoryActivity(index.directories, directoryCounts);
  const nextQuestionKeysInput = openQuestionThreadKeys ?? index.openQuestionThreadKeys;
  const nextApprovalKeysInput = requestKindKeys?.approvalRequestThreadKeys ?? index.approvalRequestThreadKeys;
  const nextUserInputKeysInput = requestKindKeys?.userInputRequestThreadKeys ?? index.userInputRequestThreadKeys;
  if (!prepared || !previous || !certifiedCollections.has(detached) || !certifiedCollections.has(detachedDirectories)) {
    return createNavigationQuerySnapshot({
      ...index,
      threads: detached,
      directories: detachedDirectories,
      observedAt,
      evaluatedAt: nextEvaluatedAt,
      inputRequestThreadKeys,
      ...(nextApprovalKeysInput !== undefined ? { approvalRequestThreadKeys: nextApprovalKeysInput } : {}),
      ...(nextUserInputKeysInput !== undefined ? { userInputRequestThreadKeys: nextUserInputKeysInput } : {}),
      ...(nextQuestionKeysInput !== undefined ? { openQuestionThreadKeys: nextQuestionKeysInput } : {}),
    });
  }
  // All aliases of the old immutable observation share this handle. Relinquish
  // its optional acceleration before updating the maps synchronously. A reader
  // still holding an older observation can always derive its own maps from it.
  previous.acceleration.projection = undefined;
  const projection = prepared;
  let ownersChanged = false;
  let bytes = previous.bytes;
  let siblingTrays = previous.trays;
  previous.trays = undefined;
  let sameLensOrder = !evaluatedAtAdvanced;
  let sameAttentionGeometry = !evaluatedAtAdvanced;
  let filingChanged = false;
  let attentionRows = !evaluatedAtAdvanced && index.observedAt !== undefined && observedAt > index.observedAt
    ? new Map<string, NavigationAttentionRowEdit>() : undefined;
  const counts = { ...(previous.counts ?? countsForThreads(index.threads, { index, inSettled: sidebarSettledResolver(projection) })) };
  const nextIndexKeys = sameKeys ? index.inputRequestThreadKeys : detachSnapshotKeys(inputRequestThreadKeys);
  const nextApprovalKeys = sameApprovalKeys ? index.approvalRequestThreadKeys : detachSnapshotKeys(requestKindKeys!.approvalRequestThreadKeys!);
  const nextUserInputKeys = sameUserInputKeys ? index.userInputRequestThreadKeys : detachSnapshotKeys(requestKindKeys!.userInputRequestThreadKeys!);
  const nextQuestionKeys = sameQuestionKeys ? index.openQuestionThreadKeys : detachSnapshotKeys(openQuestionThreadKeys);
  const nextCountContext: AttentionCountIndexContext = {
    evaluatedAt: nextEvaluatedAt,
    inputRequestThreadKeys: nextIndexKeys,
    approvalRequestThreadKeys: nextApprovalKeys,
    userInputRequestThreadKeys: nextUserInputKeys,
    openQuestionThreadKeys: nextQuestionKeys,
  };
  for (const position of replacements.keys()) {
    const old = index.threads[position]!;
    const row = detached[position]!;
    if (siblingTrays && !sameSiblingInputs(old, row)) siblingTrays = undefined;
    const sameGeometry = attentionGeometryMatches(old, row);
    filingChanged ||= isSettledDirectoryRoot(old) !== isSettledDirectoryRoot(row)
      || (!sameGeometry && projection.filedThreads.size > 0);
    sameAttentionGeometry &&= sameGeometry;
    if (attentionRows) {
      if (sameAttentionGeometry) attentionRows.set(navigationAttentionIdentity(row), { row, position });
      else attentionRows = undefined;
    }
    ownersChanged ||= row.parentThreadInstanceId !== old.parentThreadInstanceId;
    sameLensOrder &&= preservesBrowsingLensOrder(old, row);
    const candidateKey = JSON.stringify([null, row.id]);
    const candidates = projection.parentCandidates.get(candidateKey)!;
    const nextCandidates = candidates.map((candidate) => candidate === old ? row : candidate);
    projection.parentCandidates.set(candidateKey, nextCandidates);
    if (index.localInstanceId) projection.parentCandidates.set(JSON.stringify([index.localInstanceId, row.id]), nextCandidates);
    projection.threadsByIdentity.set(threadKey(row), row);
    projection.threadsByLegacyKey.set(buildThreadIdentityKey(row.source, row.id), row);
    bytes += adjustThreadCounts(counts, projection, old, -1, index);
    bytes += adjustThreadCounts(counts, projection, row, 1, nextCountContext);
  }
  const changedSignalKeys = new Set<string>();
  collectChangedKeys(index.inputRequestThreadKeys, nextIndexKeys, changedSignalKeys);
  collectChangedKeys(index.approvalRequestThreadKeys, nextApprovalKeys, changedSignalKeys);
  collectChangedKeys(index.userInputRequestThreadKeys, nextUserInputKeys, changedSignalKeys);
  collectChangedKeys(index.openQuestionThreadKeys, nextQuestionKeys, changedSignalKeys);
  for (const key of changedSignalKeys) {
    const position = projection.localPositionByLegacyKey.get(key);
    if (position === undefined || replacements.has(position)) continue;
    const row = detached[position]!;
    bytes += adjustThreadCounts(counts, projection, row, -1, index);
    bytes += adjustThreadCounts(counts, projection, row, 1, nextCountContext);
    attentionRows?.set(navigationAttentionIdentity(row), { row, position });
  }
  const next = Object.freeze({
    ...index, threads: detached, directories: detachedDirectories, observedAt,
    evaluatedAt: nextEvaluatedAt, inputRequestThreadKeys: nextIndexKeys,
    ...(nextApprovalKeys !== undefined ? { approvalRequestThreadKeys: nextApprovalKeys } : {}),
    ...(nextUserInputKeys !== undefined ? { userInputRequestThreadKeys: nextUserInputKeys } : {}),
    ...(nextQuestionKeys !== undefined ? { openQuestionThreadKeys: nextQuestionKeys } : {}),
  });
  if (filingChanged) bytes += refreshSidebarFiling(next, projection);
  const token = Symbol("navigation-index");
  snapshots.set(next, { ...previous, token, lensOrder: sameLensOrder ? previous.lensOrder : token, sharedThreads: detached, trays: carryTrayOrder(siblingTrays),
    acceleration: { projection }, bytes, counts: sameAttentionGeometry ? compactThreadCounts(counts) : undefined,
    rowOwners: ownersChanged ? snapshotRowOwners(next) : previous.rowOwners,
    attentionDelta: attentionRows && { from: previous.token, rows: attentionRows } });
  return next;
}

function snapshotRowOwners(index: NavigationQueryIndex): readonly string[] | undefined {
  const owners = new Set<string>();
  for (const thread of index.threads) {
    const target = thread.federation?.ref.target;
    if (target?.scope === "remote") owners.add(target.instanceId);
    if (thread.parentThreadInstanceId) owners.add(thread.parentThreadInstanceId);
    if (owners.size > 8) return undefined;
  }
  return [...owners].every((id) => id.length <= 120) ? Object.freeze([...owners].sort()) : undefined;
}

/** Look up membership on this observation only. An evicted projection must
 * never redirect a point read to a newer snapshot or to a mounted peer. */
export function findLocalNavigationThread(index: NavigationQueryIndex, backend: string, threadId: string) {
  if (!isAppServerBackendKind(backend)) return undefined;
  const positions = snapshots.get(index)?.acceleration.projection?.localPositionByLegacyKey;
  const matches = (thread: NavigationThreadSummary) =>
    !thread.federation && thread.source === backend && thread.id === threadId;
  if (!positions) return index.threads.findLast(matches);
  const position = positions.get(buildThreadIdentityKey(backend, threadId));
  const thread = position === undefined ? undefined : index.threads[position];
  return thread && matches(thread) ? thread : undefined;
}

/** Identity only: Attention views must not extend an inventory's retention. */
export function navigationQuerySnapshotToken(index: NavigationQueryIndex): symbol | undefined {
  return snapshots.get(index)?.token;
}

/** Only a complete, certified serving inventory can exclude off-page owners. */
export function navigationQuerySnapshotRowOwners(index: NavigationQueryIndex): readonly string[] | undefined {
  return index.coverage?.state === "complete" ? snapshots.get(index)?.rowOwners : undefined;
}

/** Immutable prefix charged once across retained owner and viewer snapshots. */
export function navigationQuerySnapshotSharedThreads(index: NavigationQueryIndex): readonly NavigationThreadSummary[] | undefined {
  return snapshots.get(index)?.sharedThreads;
}

export function navigationQuerySnapshotAuxiliaryBytes(index: NavigationQueryIndex): number {
  return snapshots.get(index)?.bytes ?? 0;
}

export function navigationQuerySnapshotTrayBytes(index: NavigationQueryIndex): number {
  return snapshots.get(index)?.trays?.bytes ?? 0;
}

/** A retention owner gives lazy tray caches spare capacity after admitting the base index. */
export function setNavigationQuerySnapshotTrayBudget(index: NavigationQueryIndex, bytes: number): void {
  const snapshot = snapshots.get(index);
  if (!snapshot) return;
  snapshot.trayBudget = Math.min(bytes, MAX_TRAY_PROJECTION_BYTES);
  if (snapshot.trays && snapshot.trays.bytes > snapshot.trayBudget) snapshot.trays = undefined;
}

/** The pool may keep a large inventory without its optional acceleration. */
export function releaseNavigationQuerySnapshotProjection(index: NavigationQueryIndex): void {
  const snapshot = snapshots.get(index);
  if (!snapshot) return;
  snapshot.acceleration.projection = undefined;
  snapshot.trays = undefined;
  snapshot.bytes = 0;
}

function hashValue(value: unknown): string {
  return createHash("sha256")
    .update(JSON.stringify(value))
    .digest("base64url");
}

export function navigationDirectoryMembershipRevision(directoryKey: string, threadKeys: Iterable<string>): string {
  return hashValue([directoryKey, [...new Set(threadKeys)].sort()]);
}

function navigationIdentity(thread: NavigationThreadSummary): NavigationIdentity {
  return {
    backend: thread.source,
    threadId: thread.id,
    ...(thread.federation?.ref.target.scope === "remote"
      ? { ownerInstanceId: thread.federation.ref.target.instanceId }
      : {}),
  };
}

function identityKey(identity: NavigationIdentity): string {
  return attentionPageKey(identity);
}

function threadKey(thread: NavigationThreadSummary): string {
  return identityKey(navigationIdentity(thread));
}

function metadataThreadKey(thread: NavigationThreadSummary): string {
  const { ownerInstanceId, backend, threadId } = navigationIdentity(thread);
  return JSON.stringify([ownerInstanceId ?? null, backend, threadId]);
}

function parentIdentity(
  thread: NavigationThreadSummary,
  candidatesByOwner: ReadonlyMap<string, readonly NavigationThreadSummary[]>,
): NavigationIdentity | undefined {
  if (!thread.parentThreadId) {
    return undefined;
  }
  let ownerInstanceId = thread.parentThreadInstanceId
    ?? (thread.federation?.ref.target.scope === "remote" ? thread.federation.ref.target.instanceId : undefined);
  // Legacy local handoffs copied their launcher's group root but omitted its
  // remote owner. Recover only from recorded provenance and an identical root,
  // never from a same-id peer guess or when a local parent really exists.
  if (!ownerInstanceId && thread.handoffOrigin?.groupingMode === "subthread"
    && !(candidatesByOwner.get(JSON.stringify([null, thread.parentThreadId])) ?? []).some((candidate) =>
      candidate.source === (thread.parentThreadBackend ?? thread.source))) {
    const origin = thread.handoffOrigin;
    const launcher = (candidatesByOwner.get(JSON.stringify([null, origin.sourceThreadId])) ?? [])
      .find((candidate) => candidate.source === origin.sourceBackend);
    if (launcher?.parentThreadId === thread.parentThreadId
      && (launcher.parentThreadBackend ?? launcher.source) === (thread.parentThreadBackend ?? thread.source)) {
      ownerInstanceId = launcher.parentThreadInstanceId;
    }
  }
  const candidates = candidatesByOwner.get(JSON.stringify([ownerInstanceId ?? null, thread.parentThreadId])) ?? [];
  // Older overlays omitted the backend. Resolve only against complete owner
  // membership; an absent or ambiguous parent remains an unresolved child.
  const parent = !thread.parentThreadBackend
    ? candidates.find((candidate) => candidate.source === thread.source) ?? (candidates.length === 1 ? candidates[0] : undefined)
    : undefined;
  const backend = thread.parentThreadBackend ?? parent?.source ?? thread.source;
  const resolvedParent = candidates.find((candidate) => candidate.source === backend);
  if (resolvedParent) ownerInstanceId = navigationIdentity(resolvedParent).ownerInstanceId;
  return {
    backend,
    threadId: thread.parentThreadId,
    ...(ownerInstanceId ? { ownerInstanceId } : {}),
  };
}

function isOrdinaryThread(thread: NavigationThreadSummary): boolean {
  return thread.codexNativeSubAgent === undefined;
}

/**
 * The top-level row a lens renders a thread under: its oldest ancestor in the
 * complete inventory. A parent that is absent leaves the thread its own root,
 * and the walk stops at the same 32 levels the group budget allows.
 */
function lensRootResolver(params: {
  filedThreads: ReadonlySet<string>;
  threadsByIdentity: ReadonlyMap<string, NavigationThreadSummary>;
  parentCandidates: ReadonlyMap<string, readonly NavigationThreadSummary[]>;
}): (thread: NavigationThreadSummary) => NavigationThreadSummary {
  const roots = new Map<NavigationThreadSummary, NavigationThreadSummary>();
  return (thread) => {
    const known = roots.get(thread);
    if (known) return known;
    let root = thread;
    const visited = new Set<NavigationThreadSummary>([thread]);
    for (let depth = 0; depth < 32; depth += 1) {
      const parent = parentIdentity(root, params.parentCandidates);
      const parentThread = parent ? params.threadsByIdentity.get(identityKey(parent)) : undefined;
      if (!parentThread || params.filedThreads.has(threadKey(parentThread)) || visited.has(parentThread)) break;
      visited.add(parentThread);
      root = parentThread;
    }
    roots.set(thread, root);
    return root;
  };
}

/** Resolve reachability against the complete inventory, never a loaded page.
 * A local child can outlive a viewer mount of its remote parent. Keep the
 * relationship on its row, but give directory/selection queries a root to
 * render until that parent is mounted again.
 */
function availableParentIdentity(
  thread: NavigationThreadSummary,
  candidatesByOwner: ReadonlyMap<string, readonly NavigationThreadSummary[]>,
  coverage: NavigationQueryCoverage | undefined,
): NavigationIdentity | undefined {
  const parent = parentIdentity(thread, candidatesByOwner);
  if (!parent) return undefined;
  // Discovery still in progress cannot establish that a parent is absent.
  if (coverage && coverage.state !== "complete") return parent;
  const candidates = candidatesByOwner.get(JSON.stringify([parent.ownerInstanceId ?? null, parent.threadId])) ?? [];
  return candidates.some((candidate) => candidate.source === parent.backend) ? parent : undefined;
}

/** Directory grouping can only hide a child under a parent in that directory.
 * Use complete membership, before pin splitting or pagination, so a parent
 * in another project cannot leave a counted child without a visible root.
 * The row keeps its actual relationship for other lenses and group actions.
 */
function directoryParentResolver(
  members: readonly NavigationThreadSummary[],
  parentCandidates: ReadonlyMap<string, readonly NavigationThreadSummary[]>,
): (thread: NavigationThreadSummary) => NavigationIdentity | undefined {
  const memberKeys = new Set(members.map(threadKey));
  return (thread) => {
    const parent = parentIdentity(thread, parentCandidates);
    return parent && memberKeys.has(identityKey(parent)) ? parent : undefined;
  };
}

type DirectorySectionKind = "active" | "snoozed" | "settled";

/**
 * Where Settle and Snooze file each thread of one project. Each thread belongs
 * to exactly one section: Settled, Snoozed, or active (Pinned / Unpinned).
 * Settlement lives on each thread (`settledAt` with no `pinnedRank`), so a
 * thread enters or leaves Settled independently of its parent. Snooze still
 * inherits from an actively snoozed ancestor unless the thread is settled.
 * Detached children render as top-level rows of their section without editing
 * `parentThreadId`, so unsettling or waking returns them to the tray they left
 * with zero writes.
 */
type DirectoryThreadSections = {
  sectionOf: (thread: NavigationThreadSummary) => DirectorySectionKind;
  inSettled: (thread: NavigationThreadSummary) => boolean;
  inSnoozed: (thread: NavigationThreadSummary) => boolean;
  /** Settled state differs from its parent in the project (settled under unsettled, or unsettled under settled). */
  detachedSettled: (thread: NavigationThreadSummary) => boolean;
  /** Snoozed while its parent in the project is not. */
  detachedSnoozed: (thread: NavigationThreadSummary) => boolean;
  /** The parent a section draws the thread under. */
  displayParent: (
    thread: NavigationThreadSummary,
    options?: { splitSettled?: boolean; splitSnoozed?: boolean },
  ) => NavigationIdentity | undefined;
};

function directoryThreadSections(
  members: readonly NavigationThreadSummary[],
  parentOf: (thread: NavigationThreadSummary) => NavigationIdentity | undefined,
  now: number,
): DirectoryThreadSections {
  const byKey = new Map(members.map((thread) => [threadKey(thread), thread]));
  const parentThreadOf = (thread: NavigationThreadSummary) => {
    const parent = parentOf(thread);
    return parent ? byKey.get(identityKey(parent)) : undefined;
  };
  const inSettled = (thread: NavigationThreadSummary): boolean => isSettledDirectoryRoot(thread);
  const snoozedCache = new Map<NavigationThreadSummary, boolean>();
  const inSnoozed = (thread: NavigationThreadSummary): boolean => {
    if (inSettled(thread)) return false;
    const chain = new Set<NavigationThreadSummary>();
    let current: NavigationThreadSummary | undefined = thread;
    let snoozed = false;
    while (current && chain.size < 32 && !chain.has(current)) {
      if (inSettled(current)) break;
      const known = snoozedCache.get(current);
      if (known !== undefined) {
        snoozed = known;
        break;
      }
      chain.add(current);
      if (isThreadSnoozed(current, now)) {
        snoozed = true;
        break;
      }
      current = parentThreadOf(current);
    }
    for (const visited of chain) snoozedCache.set(visited, snoozed);
    return snoozed;
  };
  const sectionOf = (thread: NavigationThreadSummary): DirectorySectionKind =>
    inSettled(thread) ? "settled" : inSnoozed(thread) ? "snoozed" : "active";
  const detachedSettled = (thread: NavigationThreadSummary): boolean => {
    if (!isOrdinaryThread(thread)) return false;
    const parent = parentThreadOf(thread);
    return parent !== undefined && inSettled(thread) !== inSettled(parent);
  };
  const detachedSnoozed = (thread: NavigationThreadSummary): boolean => {
    if (!isOrdinaryThread(thread) || !isThreadSnoozed(thread, now) || inSettled(thread)) return false;
    const parent = parentThreadOf(thread);
    return parent !== undefined && !inSnoozed(parent);
  };
  return {
    sectionOf,
    inSettled,
    inSnoozed,
    detachedSettled,
    detachedSnoozed,
    displayParent: (thread, { splitSettled = true, splitSnoozed = true } = {}) => {
      if ((splitSettled && detachedSettled(thread)) || (splitSnoozed && detachedSnoozed(thread))) {
        return undefined;
      }
      return parentOf(thread);
    },
  };
}

/** Settlement is per-thread, so a single row's own fields decide whether it is filed. */
function isolatedMemberIsFiled(row: NavigationThreadSummary, _directory: NavigationDirectorySummary | undefined,
  _index: NavigationQueryIndex, _projection: ProjectionIndex): boolean {
  return isSettledDirectoryRoot(row);
}

function adjustChildCount(map: Map<string, number>, key: string, sign: number): number {
  const before = map.get(key) ?? 0;
  const after = before + sign;
  if (after) map.set(key, after);
  else map.delete(key);
  return 2 * key.length * (Number(Boolean(after)) - Number(Boolean(before)));
}

function adjustFiledMember(projection: Pick<ProjectionIndex, "filedThreads" | "filedChildren" | "filedViewerChildren" | "parentCandidates">,
  row: NavigationThreadSummary, sign: 1 | -1): number {
  const key = threadKey(row);
  if (sign === 1) projection.filedThreads.add(key);
  else projection.filedThreads.delete(key);
  let bytes = 2 * key.length * sign;
  const parent = parentIdentity(row, projection.parentCandidates);
  if (parent && isOrdinaryThread(row)) {
    const parentKey = identityKey(parent);
    bytes += adjustChildCount(projection.filedChildren, parentKey, sign);
    if (parent.ownerInstanceId && navigationIdentity(row).ownerInstanceId !== parent.ownerInstanceId) {
      bytes += adjustChildCount(projection.filedViewerChildren, parentKey, sign);
    }
  }
  return bytes;
}

/** Each thread carries its own settlement (`settledAt` without `pinnedRank`). */
function buildSidebarFiling(index: NavigationQueryIndex, projection: Pick<ProjectionIndex,
  "threadsByIdentity" | "threadsByLegacyKey" | "parentCandidates">) {
  const filedThreads = new Set<string>();
  const filedChildren = new Map<string, number>();
  const filedViewerChildren = new Map<string, number>();
  const filing = { filedThreads, filedChildren, filedViewerChildren, parentCandidates: projection.parentCandidates };
  for (const row of index.threads) {
    if (!isSettledDirectoryRoot(row)) continue;
    adjustFiledMember(filing, row, 1);
  }
  return { filedThreads, filedChildren, filedViewerChildren };
}

function refreshSidebarFiling(index: NavigationQueryIndex, projection: ProjectionIndex): number {
  const keyBytes = (filing: Pick<ProjectionIndex, "filedThreads" | "filedChildren" | "filedViewerChildren">) => {
    let bytes = 0;
    for (const keys of [filing.filedThreads, filing.filedChildren.keys(), filing.filedViewerChildren.keys()]) {
      for (const key of keys) bytes += 2 * key.length;
    }
    return bytes;
  };
  const filed = buildSidebarFiling(index, projection);
  const delta = keyBytes(filed) - keyBytes(projection);
  Object.assign(projection, filed);
  return delta;
}

function sidebarSettledResolver(projection: Pick<ProjectionIndex, "filedThreads">) {
  return (row: NavigationThreadSummary) => projection.filedThreads.size > 0 && projection.filedThreads.has(threadKey(row));
}

export function sidebarThreadIsFiled(index: NavigationQueryIndex) {
  return sidebarSettledResolver(snapshots.get(index)?.acceleration.projection ?? buildProjectionIndex(index));
}

/** The local threads Settle files away, independent of pages and project filters. */
export function navigationSettledThreadResolver(index: { threads: readonly NavigationThreadSummary[]; localInstanceId?: string }) {
  if (!index.threads.some((thread) => !thread.federation && isSettledDirectoryRoot(thread))) return () => false;
  return (thread: NavigationThreadSummary) => !thread.federation && isSettledDirectoryRoot(thread);
}

/** In a partial listing a visible row can clear an old inherited placement
 * only when the owner has observed its chain through the local tray root. */
export function navigationLocalAncestryKnown(index: NavigationQueryIndex) {
  const candidates = buildParentCandidates(index);
  const local = new Map(index.threads.filter((thread) => !thread.federation).map((thread) => [threadKey(thread), thread]));
  return (thread: NavigationThreadSummary): boolean => {
    const seen = new Set<NavigationThreadSummary>();
    let current: NavigationThreadSummary | undefined = thread;
    while (current && seen.size <= 32 && !seen.has(current)) {
      seen.add(current);
      const parent = parentIdentity(current, candidates);
      if (!parent || parent.ownerInstanceId) return true;
      current = local.get(identityKey(parent));
    }
    return false;
  };
}

const settledThreadKeysByIndex = new WeakMap<NavigationQueryIndex, ReadonlySet<string>>();

export function navigationSettledThreadKeys(index: NavigationQueryIndex): ReadonlySet<string> {
  let keys = settledThreadKeysByIndex.get(index);
  if (!keys) {
    const inSettled = navigationSettledThreadResolver(index);
    keys = new Set(index.threads.filter(inSettled).map((thread) => buildThreadIdentityKey(thread.source, thread.id)));
    settledThreadKeysByIndex.set(index, keys);
  }
  return keys;
}

export function isExplicitSettledPrRequest(request: NavigationQueryRequest): boolean {
  const { query } = request;
  return request.readReason === "demand" && (query.kind === "exact" && !query.settled
    || query.kind === "children" && (query.directoryKey !== undefined || !query.settled)
    || query.kind === "directory" && query.settled === "only");
}

export function navigationDirectoriesWithActiveDemand(
  directories: NavigationDirectorySummary[], settled: ReadonlySet<string>,
): NavigationDirectorySummary[] {
  return settled.size ? directories.filter((directory) =>
    !directory.threadKeys.length || directory.threadKeys.some((key) => !settled.has(key))) : directories;
}

/** Collect detached settled and snoozed children and per-parent counts in one pass over a project. */
function collectDetachedSections(
  members: readonly NavigationThreadSummary[],
  parentOf: (thread: NavigationThreadSummary) => NavigationIdentity | undefined,
  sections: DirectoryThreadSections,
): {
  detachedSettled: ReadonlySet<NavigationThreadSummary>;
  settledChildCounts: ReadonlyMap<string, number>;
  detachedSnoozed: ReadonlySet<NavigationThreadSummary>;
  snoozedChildCounts: ReadonlyMap<string, number>;
} {
  const detachedSettled = new Set<NavigationThreadSummary>();
  const settledChildCounts = new Map<string, number>();
  const detachedSnoozed = new Set<NavigationThreadSummary>();
  const snoozedChildCounts = new Map<string, number>();
  for (const member of members) {
    if (!isOrdinaryThread(member)) continue;
    const isDetachedSettled = sections.detachedSettled(member);
    if (isDetachedSettled) {
      detachedSettled.add(member);
      const key = identityKey(parentOf(member)!);
      settledChildCounts.set(key, (settledChildCounts.get(key) ?? 0) + 1);
    }
    if (sections.detachedSnoozed(member)) {
      detachedSnoozed.add(member);
      if (!isDetachedSettled) {
        const key = identityKey(parentOf(member)!);
        snoozedChildCounts.set(key, (snoozedChildCounts.get(key) ?? 0) + 1);
      }
    }
  }
  return {
    detachedSettled: detachedSettled.size ? detachedSettled : EMPTY_DETACHED_SETTLED,
    settledChildCounts: settledChildCounts.size ? settledChildCounts : EMPTY_SETTLED_CHILD_COUNTS,
    detachedSnoozed: detachedSnoozed.size ? detachedSnoozed : EMPTY_DETACHED_SNOOZED,
    snoozedChildCounts: snoozedChildCounts.size ? snoozedChildCounts : EMPTY_SNOOZED_CHILD_COUNTS,
  };
}

/** The directory parent, except for a thread settled or snoozed apart from its tray. */
function directorySectionParentResolver(
  members: readonly NavigationThreadSummary[],
  parentCandidates: ReadonlyMap<string, readonly NavigationThreadSummary[]>,
  now: number,
): (thread: NavigationThreadSummary) => NavigationIdentity | undefined {
  const sections = directoryThreadSections(members, directoryParentResolver(members, parentCandidates), now);
  return (thread) => sections.displayParent(thread);
}

function directoryMemberThreads(
  directory: NavigationDirectorySummary | undefined,
  threadsByLegacyKey: ReadonlyMap<string, NavigationThreadSummary>,
): NavigationThreadSummary[] {
  return directory?.threadKeys
    .map((key) => threadsByLegacyKey.get(key))
    .filter((thread): thread is NavigationThreadSummary => Boolean(thread)) ?? [];
}

/**
 * The roots a project's Unpinned section lists: its directory roots that are
 * neither pinned nor settled, by the same membership and parent rules the
 * section's pages use. This owner's own threads only; a mounted peer's row
 * belongs to its owner. Most recently created first, as the section sorts.
 */
export function listNavigationDirectoryUnpinnedRoots(
  index: NavigationQueryIndex,
  directoryKey: string,
): NavigationThreadSummary[] {
  const directory = findDirectory(index, directoryKey);
  if (!directory) return [];
  const members = directoryMemberThreads(directory, buildThreadsByLegacyKey(index));
  const parentOf = directoryParentResolver(members, buildParentCandidates(index));
  const now = indexNow(index);
  const sections = directoryThreadSections(members, parentOf, now);
  return members
    .filter((thread) => !thread.federation && isOrdinaryThread(thread)
      && !sections.displayParent(thread)
      && thread.pinnedRank === undefined && !sections.inSettled(thread) && !sections.inSnoozed(thread))
    .sort(compareDirectoryMembers);
}

/**
 * Lists every thread in a local thread's tray, at any depth, that this owner
 * holds: what Settle files away with it. Within the 32-level group budget.
 * Build once per index and ask for as many threads as needed.
 */
export function navigationThreadDescendantsResolver(
  index: NavigationQueryIndex,
): (ref: { backend: NavigationThreadSummary["source"]; threadId: string }) => NavigationThreadSummary[] {
  const parentCandidates = buildParentCandidates(index);
  const children = new Map<string, NavigationThreadSummary[]>();
  for (const thread of index.threads) {
    if (thread.federation) continue;
    const parent = parentIdentity(thread, parentCandidates);
    if (!parent || parent.ownerInstanceId) continue;
    const key = identityKey(parent);
    const siblings = children.get(key) ?? [];
    siblings.push(thread);
    children.set(key, siblings);
  }
  return (ref) => {
    const result: NavigationThreadSummary[] = [];
    const seen = new Set<string>([identityKey({ backend: ref.backend, threadId: ref.threadId })]);
    let level = [...seen];
    for (let depth = 0; depth < 32 && level.length; depth += 1) {
      const next: string[] = [];
      for (const key of level) {
        for (const child of children.get(key) ?? []) {
          const childKey = threadKey(child);
          if (seen.has(childKey)) continue;
          seen.add(childKey);
          result.push(child);
          next.push(childKey);
        }
      }
      level = next;
    }
    return result;
  };
}

function matchesDirectoryKey(index: NavigationQueryIndex, directory: NavigationDirectorySummary, key: string): boolean {
  return directory.key === key || index.directoryCaseAliases?.[directory.key]?.includes(key) === true;
}

function matchesDirectoryPath(index: NavigationQueryIndex, directory: NavigationDirectorySummary, path: string): boolean {
  return directory.path === path
    || (index.directoryCaseAliases?.[directory.key] !== undefined
      && matchesDirectoryKey(index, directory, `directory:${canonicalizeNavigationPath(path)}`));
}

function findDirectory(index: NavigationQueryIndex, key: string, allowPath = false): NavigationDirectorySummary | undefined {
  return index.directories.find((directory) => matchesDirectoryKey(index, directory, key)
    || (allowPath && matchesDirectoryPath(index, directory, key)));
}

function queryDirectory(params: {
  query: NavigationQueryRequest["query"];
  index: NavigationQueryIndex;
  threadsByLegacyKey: ReadonlyMap<string, NavigationThreadSummary>;
}): NavigationDirectorySummary | undefined {
  const { query } = params;
  if (query.kind === "directory" || query.kind === "children") {
    return query.directoryKey ? findDirectory(params.index, query.directoryKey) : undefined;
  }
  if (query.kind === "messaging-threads" && query.directoryKey) {
    return findDirectory(params.index, query.directoryKey, true);
  }
  if (query.kind === "exact" && query.ancestryScope === "directory") {
    if (query.identities.length !== 1) throw new Error("Directory-scoped ancestry requires exactly one thread identity.");
    const key = identityKey(query.identities[0]!);
    return params.index.directories.find((directory) => directory.threadKeys.some((member) => {
      const thread = params.threadsByLegacyKey.get(member);
      return thread && threadKey(thread) === key;
    }));
  }
  return undefined;
}

function isActive(thread: NavigationThreadSummary): boolean {
  return isNavigationThreadRunning(thread);
}

/** Use the same optional fields and JSON field order for fresh and patched counts. */
function compactThreadCounts({ total, active, activeRemote, pinned, unread, review, approval, input, question, failed, held, delivery, blocked, waiting }: NavigationCounts): NavigationCounts {
  return {
    total,
    active,
    ...(activeRemote ? { activeRemote } : {}),
    ...(pinned ? { pinned } : {}),
    unread,
    review,
    ...(approval ? { approval } : {}),
    ...(input ? { input } : {}),
    ...(question ? { question } : {}),
    ...(failed ? { failed } : {}),
    ...(held ? { held } : {}),
    ...(delivery ? { delivery } : {}),
    ...(blocked ? { blocked } : {}),
    ...(waiting ? { waiting } : {}),
  };
}

function countsForThreads(
  threads: readonly NavigationThreadSummary[],
  options: {
    backends?: boolean;
    inSettled?: (thread: NavigationThreadSummary) => boolean;
    index?: AttentionCountIndexContext;
    /** Also tally the Directories card's state counts (the directory index). */
    threadStates?: boolean;
  } = {},
): NavigationCounts {
  const distinct = new Map<string, NavigationThreadSummary>();
  for (const thread of threads) {
    if (!isOrdinaryThread(thread)) {
      continue;
    }
    distinct.set(threadKey(thread), thread);
  }
  const now = indexNow(options.index);
  let active = 0;
  let activeRemote = 0;
  let pinned = 0;
  let unread = 0;
  let review = 0;
  let approval = 0;
  let input = 0;
  let question = 0;
  let failed = 0;
  let held = 0;
  let delivery = 0;
  let blocked = 0;
  let waiting = 0;
  const threadStates: Partial<Record<NavigationAttentionScope, number>> | undefined = options.threadStates ? {} : undefined;
  const threadGitStates: NavigationGitStateCounts | undefined = options.threadStates
    ? { uncommitted: 0, unpushed: 0, unknown: 0 }
    : undefined;
  for (const thread of distinct.values()) {
    const hasApproval = options.index ? threadHasApprovalRequest(thread, options.index) : false;
    const hasInputRequest = options.index ? threadHasUserInputRequest(thread, options.index) : false;
    const needsInput = (options.index ? threadNeedsInput(thread, options.index) : false) || hasApproval || hasInputRequest;
    const hasOpenQuestion = threadHasOpenQuestion(thread, options.index);
    const inAttention = !options.inSettled?.(thread) && isNavigationThreadInAttention(thread, { now, needsInput, hasOpenQuestion });
    const snoozed = isThreadSnoozed(thread, now);
    const threadActive = isActive(thread);
    const threadUnread = thread.inbox.inInbox && !snoozed;
    if (inAttention && threadActive) active += 1;
    if (inAttention && threadActive && thread.federation?.ref.target.scope === "remote") activeRemote += 1;
    if (thread.pinnedRank && !snoozed) pinned += 1;
    if (threadUnread) unread += 1;
    if (inAttention && !threadActive) review += 1;
    if (inAttention) {
      const scopeOptions = { now, needsInput, hasApproval, hasInputRequest, hasOpenQuestion };
      if (navigationThreadInAttentionScope(thread, "approval", scopeOptions)) approval += 1;
      if (navigationThreadInAttentionScope(thread, "input", scopeOptions)) input += 1;
      if (navigationThreadInAttentionScope(thread, "question", scopeOptions)) question += 1;
      if (navigationThreadInAttentionScope(thread, "failed", scopeOptions)) failed += 1;
      if (navigationThreadInAttentionScope(thread, "held", scopeOptions)) held += 1;
      if (navigationThreadInAttentionScope(thread, "delivery", scopeOptions)) delivery += 1;
      if (navigationThreadInAttentionScope(thread, "blocked", scopeOptions)) blocked += 1;
      if (navigationThreadInAttentionScope(thread, "waiting", scopeOptions)) waiting += 1;
    }
    if (threadStates && !options.inSettled?.(thread)) {
      addNavigationThreadStateCounts(threadStates, thread, { now, needsInput, hasApproval, hasInputRequest, hasOpenQuestion });
      if (threadGitStates) {
        addNavigationThreadGitCounts(threadGitStates, thread.gitWorkingState, {
          prs: thread.prs,
          branch: thread.observedGitBranch ?? thread.gitBranch,
          repositoryKey: thread.primaryGitRepository,
        });
      }
    }
  }
  // Provider chips need to know whether every thread shares one provider.
  // `providers` tells a Codex model provider (MathOS) apart from OpenAI;
  // `backends` stays for viewers that predate it.
  const backends = options.backends
    ? [...new Set<AppServerBackendKind>(
        [...distinct.values()].map((thread) => thread.source),
      )].sort()
    : undefined;
  const providers = options.backends
    ? [...new Set([...distinct.values()].map((thread) => threadProviderIdentity(thread.source, thread.model)))].sort()
    : undefined;
  return {
    ...compactThreadCounts({ total: distinct.size, active, activeRemote, pinned, unread, review, approval, input, question, failed, held, delivery, blocked, waiting }),
    ...(threadStates ? { threadStates } : {}),
    ...(threadGitStates ? { threadGitStates } : {}),
    ...(backends ? { backends } : {}),
    ...(providers ? { providers } : {}),
  };
}

function limitRecords<T>(items: readonly T[] | undefined): {
  items?: T[];
  truncated: boolean;
} {
  if (!items || items.length === 0) {
    return { truncated: false };
  }
  return {
    items: items.slice(0, MAX_ROW_NESTED_RECORDS),
    truncated: items.length > MAX_ROW_NESTED_RECORDS,
  };
}

function previewPullRequests(prs: PrSummary[] | undefined, stackLeadPrKey?: string): PrSummary[] | undefined {
  if (!prs || prs.length <= MAX_ROW_NESTED_RECORDS) return prs;
  // The newest PR in stack order leads unless the owner named a stack lead.
  // Readiness ties use attachment order for Minimal and stack order for the
  // overflow after removing the effective lead.
  let lead = 0;
  let representative = 0;
  const stackLead = stackLeadPrKey
    ? prs.findIndex((pr) => buildPullRequestStatusKey(pr) === stackLeadPrKey)
    : -1;
  for (let index = 1; index < prs.length; index += 1) {
    const pr = prs[index]!;
    if (comparePullRequestStack(pr, prs[lead]!) <= 0) lead = index;
    if (pullRequestRollupPriority(pr) < pullRequestRollupPriority(prs[representative]!)) {
      representative = index;
    }
  }
  const effectiveLead = stackLead >= 0 ? stackLead : lead;
  let overflowRepresentative = effectiveLead === prs.length - 1 ? prs.length - 2 : prs.length - 1;
  const active: number[] = [];
  const finished: number[] = [];
  for (let index = prs.length - 1; index >= 0; index -= 1) {
    if (index === effectiveLead) continue;
    const pr = prs[index]!;
    const best = prs[overflowRepresentative]!;
    const priority = pullRequestRollupPriority(pr) - pullRequestRollupPriority(best);
    if (priority < 0 || (priority === 0 && comparePullRequestStack(pr, best) < 0)) {
      overflowRepresentative = index;
    }
    const candidates = resolveLifecycleState(pr) === "open" ? active : finished;
    if (candidates.length < MAX_ROW_NESTED_RECORDS) candidates.push(index);
  }
  // Fill the remaining slots with recent active work, then completed history.
  const retained = new Set([lead, effectiveLead, representative, overflowRepresentative]);
  for (const index of [...active, ...finished]) {
    if (retained.size === MAX_ROW_NESTED_RECORDS) break;
    retained.add(index);
  }
  return [...retained]
    .sort((a, b) => a - b)
    .map((index) => prs[index]!);
}

export function projectNavigationPullRequests(prs?: PrSummary[], stackLeadPrKey?: string): Pick<NavigationRow, "prs" | "prsTruncated" | "prCount"> {
  const preview = previewPullRequests(prs, stackLeadPrKey);
  return {
    ...(preview?.length ? { prs: preview } : {}),
    ...(prs && prs.length > MAX_ROW_NESTED_RECORDS ? { prsTruncated: true, prCount: prs.length } : {}),
  };
}

function projectStackMemberships(thread: Pick<NavigationThreadSummary, "stacks" | "stackMemberships">): Pick<NavigationRow, "stackMemberships"> {
  const stackMemberships = readCompactStackMemberships(thread).slice(0, MAX_COMPACT_STACK_MEMBERSHIPS).flatMap((entry) => {
    if (typeof entry.key !== "string" || typeof entry.name !== "string" || !Number.isSafeInteger(entry.position)
      || !Number.isSafeInteger(entry.count) || entry.position < 1 || entry.position > entry.count) return [];
    const { heldBy, basePr } = entry;
    const positiveNumber = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value > 0;
    return [{
      key: entry.key.length <= 512 ? entry.key : createHash("sha256").update(entry.key).digest("hex"),
      name: entry.name.slice(0, 160),
      inferred: entry.inferred === true,
      position: entry.position,
      count: entry.count,
      ...(typeof entry.repository === "string" && entry.repository.length <= 512 ? { repository: entry.repository } : {}),
      ...(positiveNumber(entry.number) ? { number: entry.number } : {}),
      ...(typeof entry.trunk === "string" ? { trunk: entry.trunk.slice(0, 160) } : {}),
      ...(typeof entry.hasOpenPr === "boolean" ? { hasOpenPr: entry.hasOpenPr } : {}),
      ...(basePr && positiveNumber(basePr.number) ? {
        basePr: {
          number: basePr.number,
          ...(typeof basePr.branch === "string" && basePr.branch.length <= 1024 ? { branch: basePr.branch } : {}),
          ...(["open", "merged", "closed"].includes(basePr.lifecycleState ?? "") ? { lifecycleState: basePr.lifecycleState } : {}),
          ...(["passing", "failing", "pending", "unknown"].includes(basePr.checkState ?? "") ? { checkState: basePr.checkState } : {}),
          ...(basePr.mergeState === "conflicting" ? { mergeState: basePr.mergeState } : {}),
        },
      } : {}),
      ...(STACK_UNSETTLED_REASONS.includes(entry.unsettled!) ? { unsettled: entry.unsettled } : {}),
      ...(heldBy && typeof heldBy.branch === "string" && STACK_UNSETTLED_REASONS.includes(heldBy.reason) ? {
        heldBy: { branch: heldBy.branch.slice(0, 160), reason: heldBy.reason,
          ...(positiveNumber(heldBy.number) ? { number: heldBy.number } : {}) },
      } : {}),
      health: typeof entry.health === "string" && entry.health.length <= 16 ? entry.health : "unknown" as const,
      ...(typeof entry.threadKey === "string" && entry.threadKey.length <= 512 ? { threadKey: entry.threadKey } : {}),
      ...(typeof entry.parentThreadKey === "string" && entry.parentThreadKey.length <= 512 ? { parentThreadKey: entry.parentThreadKey } : {}),
      ...(entry.parentMerged === true ? { parentMerged: true } : {}),
      ...(positiveNumber(entry.githubStack) ? { githubStack: entry.githubStack } : {}),
      ...(Array.isArray(entry.openBelow) && entry.openBelow.length && entry.openBelow.length < entry.position
        && entry.openBelow.length <= MAX_GITHUB_STACK_OPEN_BELOW
        && entry.openBelow.every(positiveNumber) ? { openBelow: [...entry.openBelow] } : {}),
      ...(typeof entry.detailRevision === "string" && entry.detailRevision.length <= 64 ? { detailRevision: entry.detailRevision } : {}),
    }];
  });
  return stackMemberships.length ? { stackMemberships } : {};
}

function projectNavigationRow(params: {
  childCount: number;
  viewerChildCount?: number;
  settledChildCount?: number;
  snoozedChildCount?: number;
  needsInput: boolean;
  hasOpenQuestion?: boolean;
  repositories: ReadonlyMap<string, RepositoryIdentity>;
  thread: NavigationThreadSummary & { nativeSubAgentCount?: number };
  homeProject?: NavigationRowHomeProject;
  checkoutProject?: NavigationDirectorySummary;
  omitPullRequests?: boolean;
}): NavigationRow {
  const { thread } = params;
  const linkedDirectories = limitRecords(thread.federation
    // A peer's thread already carries its owner's identities. Its paths name
    // the peer's checkouts, so a local lookup could only mislabel them.
    ? thread.linkedDirectories
    : withRepositoryIdentities(thread.linkedDirectories, params.repositories));
  const reactions = limitRecords(thread.reactions);
  const messagingBindings = limitRecords(thread.messagingBindings);
  const prCiWatches = limitRecords(thread.prCiWatches);
  const nativeSubAgentCount = thread.nativeSubAgentCount ?? thread.codexNativeSubAgents?.length ?? 0;
  const contextWindow = threadContextWindowReading(thread.contextWindow?.totalTokens, thread.contextWindow?.modelContextWindow);
  const projected = {
    ref: navigationIdentity(thread),
    id: thread.id,
    source: thread.source,
    title: thread.title,
    titleSource: thread.titleSource,
    ...(thread.createdAt !== undefined ? { createdAt: thread.createdAt } : {}),
    ...(thread.updatedAt !== undefined ? { updatedAt: thread.updatedAt } : {}),
    ...(thread.archivedAt !== undefined ? { archivedAt: thread.archivedAt } : {}),
    ...(thread.threadStatus ? { threadStatus: thread.threadStatus } : {}),
    ...(thread.hasActiveSubAgent ? { hasActiveSubAgent: true } : {}),
    ...(thread.hasBackgroundTasks ? { hasBackgroundTasks: true } : {}),
    ...(thread.scheduledReturn ? { scheduledReturn: thread.scheduledReturn } : {}),
    ...(thread.hasAgentCommands ? { hasAgentCommands: true } : {}),
    inbox: thread.inbox,
    ...(thread.projectKey ? { projectKey: thread.projectKey } : {}),
    ...(params.checkoutProject ? {
      checkoutProject: {
        key: params.checkoutProject.key,
        label: params.checkoutProject.label,
        repositoryKey: params.checkoutProject.gitStatus?.originRepository ?? params.checkoutProject.repositoryKey,
      },
    } : thread.checkoutProject ? { checkoutProject: thread.checkoutProject } : {}),
    linkedDirectories: linkedDirectories.items ?? [],
    ...(linkedDirectories.truncated ? { linkedDirectoriesTruncated: true } : {}),
    ...(thread.gitBranch ? { gitBranch: thread.gitBranch } : {}),
    ...(thread.gitOriginUrl ? { gitOriginUrl: thread.gitOriginUrl } : {}),
    ...(thread.observedGitBranch
      ? { observedGitBranch: thread.observedGitBranch }
      : {}),
    ...(thread.gitWorkingState
      ? { gitWorkingState: thread.gitWorkingState }
      : {}),
    ...(thread.gitWorkingStateFetchedAt !== undefined
      ? { gitWorkingStateFetchedAt: thread.gitWorkingStateFetchedAt }
      : {}),
    ...(thread.primaryGitRepository
      ? { primaryGitRepository: thread.primaryGitRepository }
      : {}),
    ...(thread.federation
      ? {
          federation: {
            ref: thread.federation.ref,
            instanceLabel: thread.federation.instanceLabel,
            ...(thread.federation.peerStatus
              ? { peerStatus: thread.federation.peerStatus }
              : {}),
            ...(thread.federation.capabilities
              ? { capabilities: thread.federation.capabilities }
              : {}),
            ...(thread.federation.derivedFromMountedParent
              ? { derivedFromMountedParent: true }
              : {}),
            ...(thread.federation.celestialIcon
              ? { celestialIcon: thread.federation.celestialIcon }
              : {}),
          },
        }
      : {}),
    ...(thread.pinnedRank ? { pinnedRank: thread.pinnedRank } : {}),
    ...(thread.settledAt !== undefined ? { settledAt: thread.settledAt } : {}),
    ...(thread.snoozedUntil !== undefined ? { snoozedUntil: thread.snoozedUntil } : {}),
    ...(thread.snoozedAt !== undefined ? { snoozedAt: thread.snoozedAt } : {}),
    ...(thread.lastTurnFailedAt !== undefined ? { lastTurnFailedAt: thread.lastTurnFailedAt } : {}),
    ...(params.hasOpenQuestion || thread.hasOpenQuestion ? { hasOpenQuestion: true } : {}),
    ...(navigationThreadQueueHeld(thread) ? { queueHeld: true as const } : {}),
    ...(thread.dependencyWaiting ? { dependencyWaiting: true as const } : {}),
    ...(thread.dependencyReview ? { dependencyReview: true as const } : {}),
    ...(thread.dependencyBlocked ? { dependencyBlocked: true as const } : {}),
    ...(thread.parentThreadId ? { parentThreadId: thread.parentThreadId } : {}),
    ...(thread.parentThreadBackend
      ? { parentThreadBackend: thread.parentThreadBackend }
      : {}),
    ...(thread.parentThreadInstanceId
      ? { parentThreadInstanceId: thread.parentThreadInstanceId }
      : {}),
    ordinaryChildCount: params.childCount,
    ...(params.settledChildCount ? { settledChildCount: params.settledChildCount } : {}),
    ...(params.snoozedChildCount ? { snoozedChildCount: params.snoozedChildCount } : {}),
    ...(params.viewerChildCount !== undefined ? { viewerChildCount: params.viewerChildCount } : {}),
    nativeSubAgentGroupPresent: nativeSubAgentCount > 0,
    ...(nativeSubAgentCount > 0 ? { nativeSubAgentCount } : {}),
    ...(thread.subthreadsCollapsed !== undefined
      ? { subthreadsCollapsed: thread.subthreadsCollapsed }
      : {}),
    ...(reactions.items ? { reactions: reactions.items } : {}),
    ...(reactions.truncated ? { reactionsTruncated: true } : {}),
    ...(thread.lock ? { lock: thread.lock } : {}),
    ...(thread.checkoutHibernated ? { checkoutHibernated: true } : {}),
    ...(thread.keepCheckoutAwake ? { keepCheckoutAwake: true } : {}),
    ...(!params.omitPullRequests ? projectNavigationPullRequests(thread.prs, thread.stackLeadPrKey) : {}),
    ...(thread.stackLeadPrKey && thread.stackLeadPrKey.length <= 1024 ? { stackLeadPrKey: thread.stackLeadPrKey } : {}),
    ...projectStackMemberships(thread),
    ...(messagingBindings.items
      ? { messagingBindings: messagingBindings.items }
      : {}),
    ...(messagingBindings.truncated
      ? { messagingBindingsTruncated: true }
      : {}),
    ...(thread.automationSummary
      ? { automationSummary: thread.automationSummary }
      : {}),
    ...(thread.agentChange ? { agentChange: thread.agentChange } : {}),
    ...(thread.agent
      ? {
          agent: {
            name: thread.agent.name,
            instructionLineCount: thread.agent.instructionLineCount,
            instructionsTooLong: thread.agent.instructionsTooLong,
            updatedAt: thread.agent.updatedAt,
          },
        }
      : {}),
    ...(thread.executionMode ? { executionMode: thread.executionMode } : {}),
    ...(thread.model ? { model: thread.model } : {}),
    ...(contextWindow ? { contextWindow } : {}),
    ...(thread.serviceTier ? { serviceTier: thread.serviceTier } : {}),
    ...(thread.reasoningEffort
      ? { reasoningEffort: thread.reasoningEffort }
      : {}),
    ...(thread.fastMode !== undefined ? { fastMode: thread.fastMode } : {}),
    ...(thread.cyberAccessProgram !== undefined ? { cyberAccessProgram: thread.cyberAccessProgram } : {}),
    ...(thread.workspaceHandoff
      ? { workspaceHandoff: thread.workspaceHandoff }
      : {}),
    needsInput: params.needsInput,
    queueCount: thread.queuedTurns?.length ?? 0,
    queueState: thread.queuedTurns ? "ready" as const : "unknown" as const,
    ...(thread.queuedExecutionMode
      ? { queuedExecutionMode: thread.queuedExecutionMode }
      : {}),
    ...(thread.queuedNativeMode !== undefined ? { queuedNativeMode: thread.queuedNativeMode } : {}),
    ...(thread.prAutoDispatchEnabled !== undefined
      ? { prAutoDispatchEnabled: thread.prAutoDispatchEnabled }
      : {}),
    ...(thread.prAutoDispatchPending
      ? { prAutoDispatchPending: thread.prAutoDispatchPending }
      : {}),
    ...(thread.prAutoDispatchActive ? { prAutoDispatchActive: true as const } : {}),
    ...(prCiWatches.items ? { prCiWatches: prCiWatches.items } : {}),
    ...(thread.scheduledStart ? { scheduledStart: thread.scheduledStart } : {}),
    ...(params.homeProject ? { homeProject: params.homeProject } : {}),
  };
  return {
    ...projected,
    rowRevision: hashValue(projected),
  };
}

function projectDirectoryGitStatus(status: NavigationDirectoryGitStatus | undefined): NavigationDirectoryRow["gitStatus"] {
  if (!status) {
    return undefined;
  }
  return {
    ...(status.currentBranch ? { currentBranch: status.currentBranch } : {}),
    ...(status.defaultBranch ? { defaultBranch: status.defaultBranch } : {}),
    ...(status.upstreamBranch ? { upstreamBranch: status.upstreamBranch } : {}),
    ...(status.ahead !== undefined ? { ahead: status.ahead } : {}),
    ...(status.behind !== undefined ? { behind: status.behind } : {}),
    ...(status.syncState ? { syncState: status.syncState } : {}),
    ...(status.directoryMissing ? { directoryMissing: true } : {}),
    ...(status.statusUnavailableReason
      ? { statusUnavailableReason: status.statusUnavailableReason }
      : {}),
    ...(status.worktreeCreationAvailable !== undefined
      ? { worktreeCreationAvailable: status.worktreeCreationAvailable }
      : {}),
    ...(status.worktreeCreationUnavailableReason
      ? {
          worktreeCreationUnavailableReason:
            status.worktreeCreationUnavailableReason,
        }
      : {}),
  };
}

/** Retain only the fields navigation projections and Git revision proofs read,
 * dropping branch/commit inventories from every retained index snapshot. */
export function compactNavigationDirectoryGitStatus(
  status: NavigationDirectoryGitStatus | undefined,
): NavigationDirectoryGitStatus | undefined {
  if (!status) {
    return undefined;
  }
  return {
    ...projectDirectoryGitStatus(status),
    ...(status.originRepository !== undefined
      ? { originRepository: status.originRepository }
      : {}),
    ...(status.remoteRepositories !== undefined
      ? { remoteRepositories: status.remoteRepositories }
      : {}),
  };
}

export function navigationDirectoryRepositoryRevision(status: NavigationDirectoryGitStatus | undefined): string | undefined {
  const remotes = status?.remoteRepositories;
  if ((status?.originRepository?.length ?? 0) > 1024
    || (remotes && (remotes.length > 32 || remotes.some((remote) => remote.length > 1024)))) return undefined;
  return hashValue(["repository", status?.originRepository, remotes]);
}

/** Compare the current write with the serving snapshot, independently of prior notifications or writers. */
export function navigationDirectoryGitRevisions(status: NavigationDirectoryGitStatus | undefined): NavigationDirectoryGitRevisions | undefined {
  const repository = navigationDirectoryRepositoryRevision(status);
  if (!repository) return undefined;
  const descriptor = projectDirectoryGitStatus(status);
  if (Object.values(descriptor ?? {}).some((value) => typeof value === "string" && value.length > 1024)) return undefined;
  return { version: 1, repository, descriptor: hashValue(["descriptor", repository, descriptor]) };
}

/**
 * A thread with its own settle. A pin wins if both are ever stored, so a
 * thread is never in two sections.
 */
export function isSettledDirectoryRoot(thread: Pick<NavigationThreadSummary, "pinnedRank" | "settledAt">): boolean {
  return thread.pinnedRank === undefined && thread.settledAt !== undefined;
}

function buildDirectoryRows(params: {
  snapshot: NavigationQueryIndex;
  threadsByLegacyKey: Map<string, NavigationThreadSummary>;
  parentCandidates: ReadonlyMap<string, readonly NavigationThreadSummary[]>;
  includeMembershipRevision?: boolean;
}): NavigationDirectoryRow[] {
  return params.snapshot.directories.map((directory) => {
    const memberThreads = directoryMemberThreads(directory, params.threadsByLegacyKey);
    const parentOf = directoryParentResolver(memberThreads, params.parentCandidates);
    const rootThreads: NavigationThreadSummary[] = [];
    const children = new Map<string, NavigationThreadSummary[]>();
    for (const thread of memberThreads) {
      const parent = parentOf(thread);
      if (!parent) {
        rootThreads.push(thread);
      } else {
        const key = identityKey(parent);
        const siblings = children.get(key) ?? [];
        siblings.push(thread);
        children.set(key, siblings);
      }
    }
    const now = indexNow(params.snapshot);
    const pinnedRootCount = rootThreads.filter((thread) => thread.pinnedRank).length;
    const hasSettledMember = memberThreads.some((thread) => thread.settledAt !== undefined);
    const hasSnoozedMember = memberThreads.some((thread) => isThreadSnoozed(thread, now));
    const sections = hasSettledMember || hasSnoozedMember
      ? directoryThreadSections(memberThreads, parentOf, now) : undefined;
    // Count the complete unpinned forest once, without loading child pages.
    // A child's own pin does not move it out of its root's section.
    const pending = rootThreads.filter((thread) => !thread.pinnedRank);
    const visited = new Set<string>();
    let unpinnedThreadCount = 0;
    let settledUnpinnedThreadCount = 0;
    let snoozedUnpinnedThreadCount = 0;
    while (pending.length) {
      const thread = pending.pop()!;
      const key = threadKey(thread);
      if (visited.has(key)) continue;
      visited.add(key);
      if (isOrdinaryThread(thread)) {
        unpinnedThreadCount += 1;
        if (sections?.inSettled(thread)) settledUnpinnedThreadCount += 1;
        else if (sections?.inSnoozed(thread)) snoozedUnpinnedThreadCount += 1;
      }
      pending.push(...children.get(key) ?? []);
    }
    // An unsettled thread under a settled child of a pinned root detaches into
    // Unpinned (its display root is neither pinned, settled, nor snoozed).
    // Include its subtree in unpinnedThreadCount so the Unpinned count matches
    // the exact rows drawn in Unpinned.
    if (sections) {
      const detachedUnpinnedPending = memberThreads.filter((thread) =>
        !visited.has(threadKey(thread))
        && isOrdinaryThread(thread)
        && !sections.inSettled(thread)
        && !sections.inSnoozed(thread)
        && !sections.displayParent(thread)
        && thread.pinnedRank === undefined);
      while (detachedUnpinnedPending.length) {
        const thread = detachedUnpinnedPending.pop()!;
        const key = threadKey(thread);
        if (visited.has(key)) continue;
        visited.add(key);
        if (isOrdinaryThread(thread) && !sections.inSettled(thread) && !sections.inSnoozed(thread)) {
          unpinnedThreadCount += 1;
          for (const child of children.get(key) ?? []) {
            if (!sections.detachedSettled(child) && !sections.detachedSnoozed(child)) {
              detachedUnpinnedPending.push(child);
            }
          }
        }
      }
    }
    // Settled and Snoozed each draw a thread whose parent stays out as its own
    // row, including a sub-thread filed from a pinned tray.
    const ordinaryMembers = sections ? memberThreads.filter(isOrdinaryThread) : [];
    const settledRootCount = sections ? ordinaryMembers.filter((thread) =>
      sections.inSettled(thread) && !sections.displayParent(thread)).length : 0;
    const settledThreadCount = sections ? ordinaryMembers.filter(sections.inSettled).length : 0;
    const settledUnpinnedRootCount = sections ? rootThreads.filter(isSettledDirectoryRoot).length : 0;
    const snoozedRootCount = sections ? ordinaryMembers.filter((thread) =>
      sections.inSnoozed(thread) && !sections.displayParent(thread)).length : 0;
    const snoozedThreadCount = sections ? ordinaryMembers.filter(sections.inSnoozed).length : 0;
    const snoozedPinnedRootCount = sections ? rootThreads.filter((thread) =>
      thread.pinnedRank !== undefined && isThreadSnoozed(thread, now)).length : 0;
    const snoozedUnpinnedRootCount = sections ? rootThreads.filter((thread) =>
      thread.pinnedRank === undefined && isThreadSnoozed(thread, now)).length : 0;
    const nextSnoozeWakeAt = snoozedRootCount
      ? earliestNextSnoozeWakeAt(
          ordinaryMembers
            .filter((thread) => sections!.inSnoozed(thread) && isThreadSnoozed(thread, now))
            .map((thread) => thread.snoozedUntil),
          now,
        )
      : undefined;
    const gitStatus = projectDirectoryGitStatus(directory.gitStatus);
    // A checkout reads its own remotes; a placeholder carries the peer's.
    const repositoryKey = directory.gitStatus?.originRepository ?? directory.repositoryKey;
    const repositoryKeys = directory.gitStatus?.remoteRepositories?.length
      ? directory.gitStatus.remoteRepositories
      : directory.repositoryKeys;
    return {
      key: directory.key,
      kind: directory.kind,
      label: formatDirectoryDisplayLabel(directory) ?? directory.label,
      ...(directory.path ? { path: directory.path } : {}),
      ...(directory.checkoutPaths ? { checkoutPaths: directory.checkoutPaths } : {}),
      ...(repositoryKey ? { repositoryKey } : {}),
      ...(repositoryKeys?.length ? { repositoryKeys } : {}),
      ...(directory.localAvailability
        ? { localAvailability: directory.localAvailability }
        : {}),
      counts: countsForThreads(memberThreads, { index: params.snapshot, inSettled: sections?.inSettled }),
      ...(params.includeMembershipRevision ? { ownerMembershipRevision: navigationDirectoryMembershipRevision(directory.key,
        memberThreads.filter((thread) => !thread.federation).map((thread) => buildThreadIdentityKey(thread.source, thread.id))) } : {}),
      pinnedRootCount,
      unpinnedRootCount: rootThreads.length - pinnedRootCount,
      unpinnedThreadCount,
      ...(settledRootCount
        ? { settledRootCount, settledThreadCount, settledUnpinnedRootCount, settledUnpinnedThreadCount }
        : {}),
      ...(snoozedRootCount
        ? {
            snoozedRootCount,
            snoozedThreadCount,
            ...(snoozedPinnedRootCount ? { snoozedPinnedRootCount } : {}),
            ...(snoozedUnpinnedRootCount ? { snoozedUnpinnedRootCount } : {}),
            ...(snoozedUnpinnedThreadCount ? { snoozedUnpinnedThreadCount } : {}),
            ...(nextSnoozeWakeAt !== undefined ? { nextSnoozeWakeAt } : {}),
          }
        : {}),
      ...(directory.latestUpdatedAt !== undefined
        ? { latestUpdatedAt: directory.latestUpdatedAt }
        : {}),
      ...(directory.pinnedRank ? { pinnedRank: directory.pinnedRank } : {}),
      ...(directory.directoryThreadsCollapsed !== undefined
        ? { directoryThreadsCollapsed: directory.directoryThreadsCollapsed }
        : {}),
      ...(directory.settledCollapsed !== undefined
        ? { settledCollapsed: directory.settledCollapsed }
        : {}),
      ...(directory.snoozedCollapsed !== undefined
        ? { snoozedCollapsed: directory.snoozedCollapsed }
        : {}),
      // A placeholder row stands for a peer's project. It shows that
      // project's setting only when its threads name one project on one peer.
      ...(directory.forgeAutomation && (!directory.localAvailability || directory.peerProject)
        ? { forgeAutomation: directory.forgeAutomation }
        : {}),
      ...(directory.localAvailability && directory.peerProject
        ? { peerProject: directory.peerProject }
        : {}),
      ...(gitStatus ? { gitStatus } : {}),
      ...(gitStatus && directory.gitStatusFetchedAt !== undefined ? { gitStatusFetchedAt: directory.gitStatusFetchedAt } : {}),
      launchpadPresent: Boolean(directory.launchpad),
      ...(directory.launchpad?.backend ? { launchpadBackend: directory.launchpad.backend } : {}),
    };
  });
}

function selectIndexedDirectories(
  index: NavigationQueryIndex,
  query: Extract<NavigationQuery, { kind: "directory-index" }>,
): NavigationDirectorySummary[] {
  const candidates = query.keys || query.paths ? index.directories.filter((directory) =>
    query.keys?.some((key) => matchesDirectoryKey(index, directory, key) || directoryIncludesCheckout(directory, key))
    || query.paths?.some((path) => matchesDirectoryPath(index, directory, path))
    || directory.checkoutPaths?.some((path) => query.paths?.includes(path))) : index.directories;
  const filter = query.filter?.trim() ?? "";
  if (query.match === "mention") {
    return rankDirectoryMentionMatches(candidates, filter, homedir());
  }
  return filter ? candidates.filter((directory) =>
    textMatchesJumpQuery(formatDirectoryDisplayLabel(directory) ?? directory.label, filter)
    || textMatchesJumpQuery(directory.path, filter)
    || directory.checkoutPaths?.some((path) => textMatchesJumpQuery(path, filter))) : candidates;
}

/**
 * Repository identity per directory path, from the cached Git status.
 *
 * A row's `key` is an absolute path, so it names a checkout on ONE
 * machine. The Star Map's Projects lens pools a whole federation, and
 * keying its bodies on the path drew the same repository once per machine
 * (and twice on a machine holding two clones of it). The origin is the
 * only part of a checkout that reads the same everywhere.
 */
function repositoryIdentitiesByPath(
  index: NavigationQueryIndex,
): Map<string, RepositoryIdentity> {
  const identities = new Map<string, RepositoryIdentity>();
  for (const directory of index.directories) {
    // NOT trimmed: callers look these up with the same raw `path` the
    // thread carries, and normalizing on only one side is a miss that reads
    // as a repository silently failing to match.
    const path = directory.path;
    const repositoryKey = directory.gitStatus?.originRepository ?? directory.repositoryKey;
    const repositoryKeys = directory.gitStatus?.remoteRepositories;
    if (!path || (!repositoryKey && !repositoryKeys?.length)) continue;
    identities.set(path, {
      ...(repositoryKey ? { repositoryKey } : {}),
      ...(repositoryKeys?.length ? { repositoryKeys } : {}),
    });
  }
  return identities;
}

type RepositoryIdentity = Pick<LinkedDirectorySummary, "repositoryKey" | "repositoryKeys">;

/**
 * Stamp each linked directory with the repository of the checkout it names,
 * so a viewer that has never checked the project out can still tell it apart
 * from an unrelated checkout with the same folder name. The collapsed path
 * first, then the directory's own, as the Star Map's geometry looks them up.
 */
function withRepositoryIdentities(
  directories: LinkedDirectorySummary[],
  repositories: ReadonlyMap<string, RepositoryIdentity>,
): LinkedDirectorySummary[] {
  if (!repositories.size) return directories;
  return directories.map((directory) => {
    const descriptor = classifyDirectory(directory);
    // A Workspaces scratch folder names no project; never give it one.
    if (descriptor.kind !== "directory") return directory;
    const identity = (descriptor.path ? repositories.get(descriptor.path) : undefined)
      ?? repositories.get(directory.path);
    return identity ? { ...directory, ...identity } : directory;
  });
}

/** Project geometry counts primary membership once, independent of loaded cards. */
function buildProjectGeometry(
  index: NavigationQueryIndex,
  projectMembership: Pick<ProjectionIndex, "checkoutProjects" | "workspaceProjects">,
): NavigationDirectoryRow[] {
  const projects = new Map<string, NavigationDirectoryRow>();
  const launchpads = new Set(index.directories.filter((directory) => directory.launchpad).map((directory) => directory.key));
  const repositories = repositoryIdentitiesByPath(index);
  const seen = new Set<string>();
  for (const thread of index.threads) {
    if (!isStarMapOwnerThread(thread) || seen.has(threadKey(thread))) continue;
    seen.add(threadKey(thread));
    const primary = thread.linkedDirectories[0];
    const home = starMapProjectForThread(thread, projectMembership);
    const descriptor = home ?? (primary ? classifyDirectory(primary) : undefined);
    const key = descriptor?.key ?? "__no-project__";
    let project = projects.get(key);
    if (!project) {
      const segments = (descriptor?.path ?? primary?.path)?.split(/[\\/]/).filter(Boolean);
      // The collapsed path first, then the thread's own: a worktree shares
      // its repository's remote, so either answers the same question and
      // only one of them may have a cached status.
      const repositoryKey =
        (descriptor?.path ? repositories.get(descriptor.path)?.repositoryKey : undefined)
        ?? (home ? undefined : primary?.path ? repositories.get(primary.path)?.repositoryKey : undefined);
      project = {
        key,
        kind: descriptor?.kind ?? "unlinked",
        label: home?.label ?? (descriptor ? (descriptor.label !== primary?.label ? descriptor.label : segments?.at(-1) ?? descriptor.label) : "No project"),
        path: descriptor?.path,
        ...(home?.checkoutPaths ? { checkoutPaths: home.checkoutPaths } : {}),
        ...(repositoryKey ? { repositoryKey } : {}),
        counts: { total: 0, active: 0, unread: 0, review: 0 },
        pinnedRootCount: 0,
        unpinnedRootCount: 0,
        launchpadPresent: launchpads.has(key),
      };
      projects.set(key, project);
    }
    project.counts.total += 1;
    const active = isActive(thread);
    if (active) project.counts.active += 1;
    if (thread.inbox.inInbox) {
      project.counts.unread += 1;
      if (!active) project.counts.review += 1;
    }
    if (!thread.parentThreadId) {
      if (thread.pinnedRank !== undefined) project.pinnedRootCount += 1;
      else project.unpinnedRootCount += 1;
    }
    project.latestUpdatedAt = Math.max(project.latestUpdatedAt ?? 0, thread.updatedAt ?? 0);
  }

  // Keep checkout exclusions when a configured group loses its last visible
  // thread. Carry the group on the geometry of the same origin without
  // adding an empty project or a new card page for it.
  const emptyGroupsByOrigin = new Map<string, number>();
  for (const directory of index.directories) {
    if (!directory.checkoutPaths?.length || !directory.path || projects.has(directory.key)) continue;
    const origin = repositories.get(directory.path)?.repositoryKey;
    if (origin) emptyGroupsByOrigin.set(origin, (emptyGroupsByOrigin.get(origin) ?? 0) + 1);
  }
  if (emptyGroupsByOrigin.size > 0) {
    for (const project of projects.values()) {
      const emptyGroupCount = project.repositoryKey && emptyGroupsByOrigin.get(project.repositoryKey);
      if (emptyGroupCount) project.emptyCheckoutGroupCount = emptyGroupCount;
    }
  }
  return [...projects.values()].sort((left, right) => left.key.localeCompare(right.key));
}

function normalizeQuery(query: NavigationQuery): NavigationQuery {
  if (query.kind === "group-members") return { ...query, roots: [...query.roots].sort((left, right) => identityKey(left).localeCompare(identityKey(right))) };
  if (query.kind === "messaging-threads" || query.kind === "messaging-projects") {
    return { ...query, filter: query.filter?.trim().toLowerCase() || undefined,
      ...(query.allowedBackends ? { allowedBackends: [...new Set(query.allowedBackends)].sort() } : {}) };
  }

  if (query.kind === "star-map") {
    const reactions = normalizeNavigationReactionFilter(query.reactions);
    return {
      kind: "star-map",
      ...(query.projectKey !== undefined ? { projectKey: query.projectKey } : {}),
      filters: Object.fromEntries(Object.entries(query.filters)
        .filter(([, value]) => value !== "neutral").sort(([left], [right]) => left.localeCompare(right))),
      ...(reactions ? { reactions } : {}),
    };
  }
  if (query.kind === "lens" || query.kind === "directory-index") {
    const reactions = query.kind === "lens" ? normalizeNavigationReactionFilter(query.reactions) : undefined;
    return {
      ...query,
      ...(query.kind === "lens" ? { reactions } : {}),
      ...(query.kind === "directory-index" ? { threadFilter: normalizeNavigationThreadFilter(query.threadFilter) } : {}),
      ...(query.kind === "directory-index" && query.keys ? { keys: [...new Set(query.keys)].sort() } : {}),
      ...(query.kind === "directory-index" && query.paths ? { paths: [...new Set(query.paths)].sort() } : {}),
      ...(query.filter?.trim().toLowerCase()
        ? { filter: query.filter.trim().toLowerCase() }
        : { filter: undefined }),
    };
  }
  if (query.kind === "search") {
    return { ...query, text: query.text.trim().toLowerCase() };
  }
  if (query.kind === "directory") {
    return {
      ...query,
      threadFilter: normalizeNavigationThreadFilter(query.threadFilter),
      roots: query.roots ?? "all",
      disclosedParentThreadKeys: [
        ...new Set(query.disclosedParentThreadKeys ?? []),
      ].sort(),
    };
  }
  if (query.kind === "exact") {
    return {
      ...query,
      identities: [...query.identities].sort((left, right) =>
        identityKey(left).localeCompare(identityKey(right))),
    };
  }
  return query;
}

export function navigationQueryKey(request: NavigationQueryRequest): string {
  return hashValue({
    inventory: request.inventory ?? "owner",
    backend: request.backend ?? "all",
    attentionView: request.attentionView,
    ...(isThreadLinkNavigationQuery(request) ? { threadLink: true } : {}),
    query: normalizeQuery(request.query),
  });
}

function rowOrderKey(index: number): string {
  return index.toString(36).padStart(10, "0");
}

/** Inputs to Inbox/Recents filtering, root placement and ordering in selectQueryThreads.
 * Attention has its own per-view membership and rank and always selects afresh. */
function preservesBrowsingLensOrder(old: NavigationThreadSummary, row: NavigationThreadSummary): boolean {
  return old.id === row.id && old.source === row.source && old.title === row.title
    && old.createdAt === row.createdAt && old.updatedAt === row.updatedAt && old.pinnedRank === row.pinnedRank
    && old.settledAt === row.settledAt && old.snoozedUntil === row.snoozedUntil
    && old.parentThreadId === row.parentThreadId && old.parentThreadBackend === row.parentThreadBackend
    && old.parentThreadInstanceId === row.parentThreadInstanceId && isOrdinaryThread(old) === isOrdinaryThread(row)
    && isDeepStrictEqual(old.federation, row.federation) && isDeepStrictEqual(old.handoffOrigin, row.handoffOrigin)
    && isDeepStrictEqual(old.linkedDirectories, row.linkedDirectories);
}

function attentionGeometryMatches(old: NavigationThreadSummary, row: NavigationThreadSummary): boolean {
  return old.id === row.id && old.source === row.source && isOrdinaryThread(old) === isOrdinaryThread(row)
    && old.parentThreadId === row.parentThreadId && old.parentThreadBackend === row.parentThreadBackend
    && isSettledDirectoryRoot(old) === isSettledDirectoryRoot(row)
    && old.parentThreadInstanceId === row.parentThreadInstanceId && old.projectKey === row.projectKey
    && isDeepStrictEqual(old.federation, row.federation) && isDeepStrictEqual(old.handoffOrigin, row.handoffOrigin)
    && isDeepStrictEqual(old.linkedDirectories, row.linkedDirectories);
}

function compareUpdated(left: NavigationThreadSummary, right: NavigationThreadSummary): number {
  return (right.updatedAt ?? 0) - (left.updatedAt ?? 0)
    || threadKey(left).localeCompare(threadKey(right));
}

function compareCreated(left: NavigationThreadSummary, right: NavigationThreadSummary): number {
  return (right.createdAt ?? 0) - (left.createdAt ?? 0)
    || threadKey(left).localeCompare(threadKey(right));
}

function compareDirectoryMembers(
  left: NavigationThreadSummary,
  right: NavigationThreadSummary,
): number {
  if (Boolean(left.pinnedRank) !== Boolean(right.pinnedRank)) {
    return left.pinnedRank ? -1 : 1;
  }
  if (left.pinnedRank && right.pinnedRank) {
    const pinned = comparePinnedThreads(left, right);
    if (pinned !== 0) return pinned;
  }
  return compareCreated(left, right);
}

function isStarMapOwnerThread(thread: NavigationThreadSummary): boolean {
  return isOrdinaryThread(thread) && thread.archivedAt === undefined
    && thread.federation?.ref.target.scope !== "remote";
}

function checkoutProjectForThread(
  thread: NavigationThreadSummary,
  checkoutProjects: ProjectionIndex["checkoutProjects"],
): NavigationDirectorySummary | undefined {
  return thread.federation ? undefined : checkoutProjects.get(buildThreadIdentityKey(thread.source, thread.id));
}

function starMapProjectForThread(
  thread: NavigationThreadSummary,
  { workspaceProjects, checkoutProjects }: Pick<ProjectionIndex, "checkoutProjects" | "workspaceProjects">,
): NavigationDirectorySummary | undefined {
  return workspaceProjects.get(buildThreadIdentityKey(thread.source, thread.id))
    ?? checkoutProjectForThread(thread, checkoutProjects);
}

function starMapProjectKey(
  thread: NavigationThreadSummary,
  projectMembership: Pick<ProjectionIndex, "checkoutProjects" | "workspaceProjects">,
): string {
  const home = starMapProjectForThread(thread, projectMembership);
  if (home) return home.key;
  const primary = thread.linkedDirectories[0];
  return primary ? classifyDirectory(primary).key : "__no-project__";
}

function threadNeedsInput(
  thread: NavigationThreadSummary,
  index: Pick<NavigationQueryIndex, "inputRequestThreadKeys" | "approvalRequestThreadKeys" | "userInputRequestThreadKeys">,
): boolean {
  if (thread.federation) return false;
  const key = buildThreadIdentityKey(thread.source, thread.id);
  return (index.inputRequestThreadKeys?.has(key) ?? false)
    || (index.approvalRequestThreadKeys?.has(key) ?? false)
    || (index.userInputRequestThreadKeys?.has(key) ?? false);
}

function starMapSignals(thread: NavigationThreadSummary, index: NavigationQueryIndex): NavigationStarMapSignals {
  const active = isActive(thread);
  const unread = thread.inbox.inInbox && thread.inbox.reason === "updated-since-seen";
  return {
    active,
    unread,
    attention: active || unread,
    approval: threadNeedsInput(thread, index),
    pr: thread.prs?.some((pr) => pr.state !== "merged" && pr.state !== "closed"
      && pr.lifecycleState !== "merged" && pr.lifecycleState !== "closed") ?? false,
    unpushed: effectiveUnpushedCommitCount({
      prs: thread.prs,
      gitWorkingState: thread.gitWorkingState,
      branch: thread.observedGitBranch ?? thread.gitBranch,
      repositoryKey: thread.primaryGitRepository,
    }) > 0,
    pinned: thread.pinnedRank !== undefined,
    agent: thread.agent !== undefined,
    ...(thread.reactions?.length ? { reactions: thread.reactions } : {}),
  };
}

function selectQueryThreads(params: {
  filedThreads: Set<string>;
  query: NavigationQuery;
  index: NavigationQueryIndex;
  threadsByIdentity: Map<string, NavigationThreadSummary>;
  threadsByLegacyKey: Map<string, NavigationThreadSummary>;
  parentCandidates: ReadonlyMap<string, readonly NavigationThreadSummary[]>;
  checkoutProjects: ProjectionIndex["checkoutProjects"];
  workspaceProjects: ProjectionIndex["workspaceProjects"];
  trayMembers?: ReadonlySet<NavigationThreadSummary>;
  detachedSettled?: ReadonlySet<NavigationThreadSummary>;
  detachedSnoozed?: ReadonlySet<NavigationThreadSummary>;
  directoryMembers?: readonly NavigationThreadSummary[];
  directoryParentOf?: (thread: NavigationThreadSummary) => NavigationIdentity | undefined;
  directorySections?: DirectoryThreadSections;
  trays?: TrayProjection;
  onWork?: NavigationProjectionWork;
  /** A split lens's root resolver, shared with the page's collection size. */
  lensRootOf?: (thread: NavigationThreadSummary) => NavigationThreadSummary;
}): NavigationThreadSummary[] {
  const query = params.query;
  const inSettled = sidebarSettledResolver(params);
  const now = indexNow(params.index);
  if (query.kind === "children") {
    const key = identityKey(query.parent);
    const parent = params.threadsByIdentity.get(key);
    const members = params.trayMembers;
    if (query.directoryKey !== undefined && (!parent || !members?.has(parent))) return [];
    const candidates = params.trays
      ? orderedSiblings(params.trays, key, params)?.keys.map((id) => params.threadsByIdentity.get(id)!) ?? []
      : params.index.threads;
    params.onWork?.("tray-candidates", candidates.length);
    // A tray outside Settled / Snoozed leaves out each child filed apart from
    // it. Reuse the cached per-directory detached sets when available so
    // opening T trays in an M-thread project stays O(M + T).
    const detachedSettled = members && query.settled === "exclude" ? params.detachedSettled : undefined;
    const detachedSnoozed = members && query.snoozed === "exclude" ? params.detachedSnoozed : undefined;
    const children = candidates.filter((thread) => (!members || members.has(thread))
      && !(query.settled === "exclude" && !members && inSettled(thread))
      && !detachedSettled?.has(thread)
      && !detachedSnoozed?.has(thread)
      && (params.trays !== undefined || (isOrdinaryThread(thread)
        && childParentKey(thread, params.parentCandidates) === key)));
    return params.trays ? children : sortSubthreadSummaries(parent ?? {}, children);
  }
  // Exact selection uses the prepared identity map.
  const ordinaryThreads = query.kind === "exact" ? [] : params.index.threads.filter(isOrdinaryThread);
  if (query.kind === "messaging-threads" || query.kind === "messaging-projects") {
    const directory = query.directoryKey ? findDirectory(params.index, query.directoryKey, true) : undefined;
    const members = directory ? new Set(directory.threadKeys.flatMap((key) => {
      const thread = params.threadsByLegacyKey.get(key);
      return thread ? [threadKey(thread)] : [];
    })) : undefined;
    const filter = query.kind === "messaging-threads" ? query.filter?.trim().toLowerCase() : undefined;
    return ordinaryThreads.filter((thread) => {
      if (query.agentOnly && !thread.agent) return false;
      if (query.excludeFullAccess && thread.executionMode === "full-access") return false;
      if (query.allowedBackends && !query.allowedBackends.includes(thread.source)) return false;
      if (query.directoryKey && (!members || !members.has(threadKey(thread)))) return false;
      if (!filter) return true;
      // Preserve searches on the automation picker's displayed provider metadata.
      const provider = thread.source.startsWith("acp:") ? thread.source.slice("acp:".length) : thread.source;
      const pickerText = `${thread.agent?.name ?? thread.title} ${provider} - ${thread.title} ${thread.title}`;
      return [pickerText, thread.id, thread.title, thread.summary, thread.agent?.name, thread.agent?.instructions, thread.projectKey,
        ...thread.linkedDirectories.flatMap((linked) => [linked.label, linked.path, linked.worktreePath])]
        .some((value) => value?.toLowerCase().includes(filter));
    }).sort(compareUpdated);
  }
  if (query.kind === "directory-index" || query.kind === "star-map-geometry" || query.kind === "model-inventory") {
    return [];
  }
  if (query.kind === "star-map") {
    const projectKey = query.projectKey ? findDirectory(params.index, query.projectKey)?.key ?? query.projectKey : undefined;
    const reactions = normalizeNavigationReactionFilter(query.reactions);
    return ordinaryThreads.filter(isStarMapOwnerThread)
      .filter((thread) => projectKey === undefined || starMapProjectKey(thread, params) === projectKey)
      .filter((thread) => ((thread.pinnedRank !== undefined && query.filters.pinned !== "exclude")
        || passesNavigationStarMapFilters(starMapSignals(thread, params.index), query.filters))
        && passesNavigationReactionFilter(thread.reactions, reactions))
      .sort((left, right) => {
        if ((left.pinnedRank !== undefined) !== (right.pinnedRank !== undefined)) return left.pinnedRank !== undefined ? -1 : 1;
        return left.pinnedRank !== undefined && right.pinnedRank !== undefined
          ? comparePinnedThreads(left, right) : compareUpdated(left, right);
      });
  }
  if (query.kind === "lens") {
    const rootOf = params.lensRootOf;
    const reactions = normalizeNavigationReactionFilter(query.reactions);
    const filter = lensTextFilter(query);
    const threads = ordinaryThreads
      .filter((thread) => {
        if (!inLensBeforeReactions(thread, query, params.index, inSettled, filter)) return false;
        if (!passesNavigationReactionFilter(thread.reactions, reactions)) return false;
        // A subtree follows its root, so a pinned thread's children render
        // in its tray in the Pinned group and never orphaned in the list.
        // An actively snoozed pinned root leaves the Pinned group until it wakes.
        if (rootOf) {
          const root = rootOf(thread);
          const inPinnedGroup = root.pinnedRank !== undefined && !isThreadSnoozed(root, now);
          if (inPinnedGroup !== (query.roots === "pinned")) return false;
        }
        return true;
      });
    if (rootOf && query.roots === "pinned") {
      // One global pin order, the same rank Directories edits. A root's
      // descendants sort directly behind it, in creation order.
      return threads.sort((left, right) => {
        const leftRoot = rootOf(left);
        const rightRoot = rootOf(right);
        if (leftRoot !== rightRoot) return comparePinnedThreads(leftRoot, rightRoot);
        if ((left === leftRoot) !== (right === rightRoot)) return left === leftRoot ? -1 : 1;
        return compareCreated(left, right);
      });
    }
    return threads.sort(query.lens === "recents" ? compareCreated : compareUpdated);
  }
  if (query.kind === "directory") {
    const directory = findDirectory(params.index, query.directoryKey);
    if (!directory) return [];
    const disclosedParents = new Set(query.disclosedParentThreadKeys ?? []);
    const members = params.directoryMembers ?? directoryMemberThreads(directory, params.threadsByLegacyKey);
    const threadFilter = normalizeNavigationThreadFilter(query.threadFilter);
    if (threadFilter) {
      // A filtered project lists each match as its own row, split by its own
      // pin, with Settled and Snoozed left out (a Snooze breakthrough still
      // matches): the count the card showed is the rows the project lists.
      return members
        .filter((thread) => !inSettled(thread)
          && (query.roots === "pinned" ? thread.pinnedRank !== undefined
            : query.roots === "unpinned" ? thread.pinnedRank === undefined : true)
          && threadMatchesFilter(thread, threadFilter, params.index))
        .sort(compareDirectoryMembers);
    }
    const parentOf = params.directoryParentOf ?? directoryParentResolver(members, params.parentCandidates);
    const splitSettled = query.settled !== undefined;
    const splitSnoozed = query.snoozed !== undefined;
    const sections = splitSettled || splitSnoozed
      ? (params.directorySections ?? directoryThreadSections(members, parentOf, now)) : undefined;
    return members
      .filter((thread) => {
        if (sections && splitSettled && sections.inSettled(thread) !== (query.settled === "only")) return false;
        if (sections && splitSnoozed && sections.inSnoozed(thread) !== (query.snoozed === "only")) return false;
        const parent = sections ? sections.displayParent(thread, { splitSettled, splitSnoozed }) : parentOf(thread);
        if (parent) return disclosedParents.has(buildThreadIdentityKey(parent.backend, parent.threadId));
        if (query.snoozed === "only") return true;
        return query.roots === "pinned" ? thread.pinnedRank !== undefined
          : query.roots === "unpinned" ? thread.pinnedRank === undefined : true;
      })
      .sort(query.snoozed === "only"
        ? (left, right) => (left.snoozedUntil ?? Infinity) - (right.snoozedUntil ?? Infinity) || compareDirectoryMembers(left, right)
        : compareDirectoryMembers);
  }
  if (query.kind === "group-members") {
    const ordinary = new Set(ordinaryThreads);
    const children = new Map<string, NavigationThreadSummary[]>();
    for (const thread of ordinaryThreads) {
      const parent = parentIdentity(thread, params.parentCandidates);
      if (!parent) continue;
      const key = identityKey(parent);
      const members = children.get(key) ?? [];
      members.push(thread);
      children.set(key, members);
    }
    const result: NavigationThreadSummary[] = [];
    const visited = new Set<string>();
    const visiting = new Set<string>();
    const visit = (ref: NavigationIdentity, depth: number): void => {
      const key = identityKey(ref);
      if (visited.has(key)) return;
      if (visiting.has(key) || depth > 32) throw new Error("Thread group has a cycle or exceeds the 32-level group budget.");
      visiting.add(key);
      for (const child of children.get(key) ?? []) visit(navigationIdentity(child), depth + 1);
      visiting.delete(key);
      visited.add(key);
      const thread = params.threadsByIdentity.get(key);
      if (thread && ordinary.has(thread)) result.push(thread);
    };
    for (const root of query.roots) visit(root, 0);
    return result;
  }
  if (query.kind === "search") {
    const text = query.text.trim().toLowerCase();
    if (!text) return [];
    return rankThreadJumpMatches(ordinaryThreads, text);
  }

  const selected = new Map<string, NavigationThreadSummary>();
  const visiting = new Set<string>();
  const directory = queryDirectory(params);
  // Selection in Directories stops at a thread settled or snoozed apart from
  // its tray: Settled or Snoozed draws it as its own row.
  const parentOf = query.ancestryScope === "directory"
    ? directorySectionParentResolver(directoryMemberThreads(directory, params.threadsByLegacyKey), params.parentCandidates, now) : undefined;
  const addWithAncestry = (thread: NavigationThreadSummary): void => {
    const key = threadKey(thread);
    if (selected.has(key) || visiting.has(key)) return;
    visiting.add(key);
    const parent = parentOf ? parentOf(thread) : parentIdentity(thread, params.parentCandidates);
    if (query.includeAncestry && parent) {
      const parentThread = params.threadsByIdentity.get(identityKey(parent));
      if (parentThread && !(query.settled && inSettled(parentThread))) addWithAncestry(parentThread);
    }
    selected.set(key, thread);
    visiting.delete(key);
  };
  for (const identity of query.identities.slice(0, NAVIGATION_QUERY_MAX_PAGE_ROWS)) {
    const thread = params.threadsByIdentity.get(identityKey(identity));
    if (thread && !(query.settled === "exclude" && inSettled(thread))) addWithAncestry(thread);
  }
  return [...selected.values()];
}

function withThreadFilterMatchCounts(rows: NavigationDirectoryRow[], counts: ReadonlyMap<string, number> | undefined): NavigationDirectoryRow[] {
  return counts ? rows.map((row) => ({ ...row, threadFilterMatchCount: counts.get(row.key) ?? 0 })) : rows;
}

/** The Directories thread filter with the owner's pending-request signals. */
function threadMatchesFilter(
  thread: NavigationThreadSummary,
  filter: NonNullable<ReturnType<typeof normalizeNavigationThreadFilter>>,
  index: NavigationQueryIndex,
): boolean {
  return isOrdinaryThread(thread) && passesNavigationThreadFilter(thread, filter, navigationThreadFilterSignals(thread, index));
}

/** The pending requests and clock a row does not carry, as the thread filter reads them. */
export function navigationThreadFilterSignals(
  thread: NavigationThreadSummary,
  index: AttentionCountIndexContext,
): NavigationThreadStateSignals {
  const hasApproval = threadHasApprovalRequest(thread, index);
  const hasInputRequest = threadHasUserInputRequest(thread, index);
  return {
    now: indexNow(index),
    needsInput: threadNeedsInput(thread, index) || hasApproval || hasInputRequest,
    hasApproval,
    hasInputRequest,
    hasOpenQuestion: threadHasOpenQuestion(thread, index),
  };
}

function lensTextFilter(query: Extract<NavigationQuery, { kind: "lens" }>): string | undefined {
  return query.filter?.trim().toLowerCase() || undefined;
}

/**
 * Lens membership as everything but the emoji filter decides it: not
 * filed in Settled, inside the Attention scope, and matching the text
 * filter. The emoji facets count this population, so a chip's number is
 * what clicking it can show.
 */
function inLensBeforeReactions(
  thread: NavigationThreadSummary,
  query: Extract<NavigationQuery, { kind: "lens" }>,
  index: NavigationQueryIndex,
  inSettled: (thread: NavigationThreadSummary) => boolean,
  /** `lensTextFilter(query)`, computed once per pass. */
  filter: string | undefined,
): boolean {
  if (inSettled(thread)) return false;
  if (query.lens === "attention" && !matchesAttentionScope(thread, query, index)) return false;
  if (!filter) return true;
  return thread.title.toLowerCase().includes(filter)
    || thread.linkedDirectories.some((directory) => directory.path.toLowerCase().includes(filter));
}

/**
 * The emoji the sidebar's lens cards offer, on the main sidebar's
 * `directory-index` page: that page is read whatever lens is shown, which is
 * what lets each card offer them from any tab. `attention` counts Attention's
 * members; `lens` counts Updated's, which are Created's too (every ordinary
 * thread outside Settled). Drafts is counted by the viewer, whose drafts they
 * are. Threads without reactions skip the membership test, so the pass stays
 * one cheap scan on a large profile, and an observation is immutable, so its
 * counts are cached with it.
 */
type ReactionFacetCounts = { attention: NavigationReactionFacet[]; lens: NavigationReactionFacet[] };

const reactionFacetCache = new WeakMap<NavigationQueryIndex, ReactionFacetCounts>();

function sidebarReactionFacets(
  request: NavigationQueryRequest,
  index: NavigationQueryIndex,
  inSettled: (thread: NavigationThreadSummary) => boolean,
): ReactionFacetCounts | undefined {
  const query = request.query;
  if (query.kind !== "directory-index" || query.keys || query.paths || query.match || query.filter?.trim()
    || request.consumer !== "main-sidebar") return undefined;
  const hit = reactionFacetCache.get(index);
  if (hit) return hit;
  const attention: Extract<NavigationQuery, { kind: "lens" }> = { kind: "lens", lens: "attention" };
  const updated: Extract<NavigationQuery, { kind: "lens" }> = { kind: "lens", lens: "inbox" };
  const attentionLists: string[][] = [];
  const lensLists: string[][] = [];
  for (const thread of index.threads) {
    if (!thread.reactions?.length || !isOrdinaryThread(thread)) continue;
    if (inLensBeforeReactions(thread, updated, index, inSettled, undefined)) lensLists.push(thread.reactions);
    if (inLensBeforeReactions(thread, attention, index, inSettled, undefined)) attentionLists.push(thread.reactions);
  }
  const facets = {
    attention: countNavigationReactionFacets(attentionLists),
    lens: countNavigationReactionFacets(lensLists),
  };
  reactionFacetCache.set(index, facets);
  return facets;
}

function matchesAttentionScope(
  thread: NavigationThreadSummary,
  query: Extract<NavigationQuery, { kind: "lens" }>,
  index: NavigationQueryIndex,
): boolean {
  const now = indexNow(index);
  const hasApproval = threadHasApprovalRequest(thread, index);
  const hasInputRequest = threadHasUserInputRequest(thread, index);
  const needsInput = threadNeedsInput(thread, index) || hasApproval || hasInputRequest;
  const hasOpenQuestion = threadHasOpenQuestion(thread, index);
  return isNavigationThreadInAttention(thread, { now, needsInput, hasOpenQuestion })
    && (!query.attention || navigationThreadInAttentionScope(thread, query.attention, {
      now,
      needsInput,
      hasApproval,
      hasInputRequest,
      hasOpenQuestion,
    }));
}

function buildModelInventory(threads: readonly NavigationThreadSummary[]): NavigationModelInventoryRow[] {
  const groups = new Map<string, NavigationModelInventoryRow>();
  for (const thread of threads) {
    const model = thread.model?.trim() || undefined;
    const key = JSON.stringify([thread.source, model, thread.modelMigrationRevision]);
    const group = groups.get(key) ?? { backend: thread.source, model, modelMigrationRevision: thread.modelMigrationRevision, threadCount: 0, fastThreadCount: 0 };
    group.threadCount += 1;
    if (thread.fastMode === true || thread.serviceTier === "ultrafast") group.fastThreadCount += 1;
    groups.set(key, group);
  }
  return [...groups].sort(([left], [right]) => left.localeCompare(right)).map(([, group]) => group);
}

/**
 * The Directories project each thread this instance owns is filed under, for
 * `group-members` rows. A viewer reads its pinned rows through those pages
 * and shows the project's Forge Automation on the placeholder row that
 * stands for it. A peer's thread and a placeholder carry none: their project
 * belongs to another instance.
 */
function buildHomeProjects(
  directories: readonly NavigationDirectorySummary[],
  threadsByLegacyKey: ReadonlyMap<string, NavigationThreadSummary>,
): Map<NavigationThreadSummary, NavigationRowHomeProject> {
  const homes = new Map<NavigationThreadSummary, NavigationRowHomeProject>();
  for (const directory of directories) {
    if (directory.kind !== "directory" || !directory.key.startsWith("directory:")
      || directory.localAvailability) continue;
    const home: NavigationRowHomeProject = {
      directoryKey: directory.key,
      ...(directory.forgeAutomation ? { forgeAutomation: directory.forgeAutomation } : {}),
    };
    for (const key of directory.threadKeys) {
      const thread = threadsByLegacyKey.get(key);
      if (thread && !thread.federation && !homes.has(thread)) homes.set(thread, home);
    }
  }
  return homes;
}

function directoryThreadKey(thread: NavigationThreadSummary): string {
  return thread.federation?.ref.target.scope === "remote"
    ? federatedThreadIdentityKey(thread.federation.ref) : buildThreadIdentityKey(thread.source, thread.id);
}

function buildThreadsByLegacyKey(index: NavigationQueryIndex): Map<string, NavigationThreadSummary> {
  return new Map(index.threads.map((thread) => [directoryThreadKey(thread), thread]));
}

function buildParentCandidates(index: { threads: readonly NavigationThreadSummary[]; localInstanceId?: string }): Map<string, NavigationThreadSummary[]> {
  const parentCandidates = new Map<string, NavigationThreadSummary[]>();
  for (const thread of index.threads) {
    const ref = navigationIdentity(thread);
    const key = JSON.stringify([ref.ownerInstanceId ?? null, ref.threadId]);
    const candidates = parentCandidates.get(key) ?? [];
    candidates.push(thread);
    parentCandidates.set(key, candidates);
    // Federation relationships carry an absolute owner ID, including when
    // that owner is this viewer. Alias only our known identity to local rows.
    if (!ref.ownerInstanceId && index.localInstanceId) {
      parentCandidates.set(JSON.stringify([index.localInstanceId, ref.threadId]), candidates);
    }
  }
  return parentCandidates;
}

function buildChildCounts(
  threads: readonly NavigationThreadSummary[] | ReadonlySet<NavigationThreadSummary>,
  prepared: Pick<ProjectionIndex, "threadsByIdentity" | "parentCandidates">,
  onWork?: NavigationProjectionWork,
  pinnedSettledChildCounts?: Map<string, number>,
): ChildCounts {
  const childCountByParent = new Map<string, number>();
  const viewerChildCountByParent = new Map<string, number>();
  const scoped = threads instanceof Set ? threads : undefined;
  onWork?.("children", scoped ? scoped.size : (threads as readonly NavigationThreadSummary[]).length);
  for (const thread of threads) {
    const parent = parentIdentity(thread, prepared.parentCandidates);
    if (!parent || !isOrdinaryThread(thread)) continue;
    const key = identityKey(parent);
    if (scoped) {
      const parentThread = prepared.threadsByIdentity.get(key);
      if (!parentThread || !scoped.has(parentThread)) continue;
      if (pinnedSettledChildCounts && parentThread.pinnedRank !== undefined && isSettledDirectoryRoot(thread)) {
        pinnedSettledChildCounts.set(key, (pinnedSettledChildCounts.get(key) ?? 0) + 1);
      }
    }
    childCountByParent.set(key, (childCountByParent.get(key) ?? 0) + 1);
    if (parent.ownerInstanceId && navigationIdentity(thread).ownerInstanceId !== parent.ownerInstanceId) {
      viewerChildCountByParent.set(key, (viewerChildCountByParent.get(key) ?? 0) + 1);
    }
  }
  return { childCountByParent, viewerChildCountByParent };
}

function childParentKey(thread: NavigationThreadSummary, candidates: ReadonlyMap<string, readonly NavigationThreadSummary[]>): string | undefined {
  const parent = parentIdentity(thread, candidates);
  return parent && identityKey(parent);
}

// Buckets retain identities and ranks only. Directory membership and rows must
// come from the current observation, including after a status-only patch.
function carryTrayOrder(trays: TrayProjection | undefined): TrayProjection | undefined {
  return trays && { ...trays, directories: new WeakMap(), bytes: trays.indexBytes };
}

function sameSiblingInputs(left: NavigationThreadSummary, right: NavigationThreadSummary): boolean {
  return left === right || (left.id === right.id && left.source === right.source
    && left.createdAt === right.createdAt && isOrdinaryThread(left) === isOrdinaryThread(right)
    && left.parentThreadId === right.parentThreadId && left.parentThreadBackend === right.parentThreadBackend
    && left.parentThreadInstanceId === right.parentThreadInstanceId
    && isDeepStrictEqual(left.federation?.ref.target, right.federation?.ref.target)
    && isDeepStrictEqual(left.handoffOrigin, right.handoffOrigin)
    && isDeepStrictEqual(left.subthreadOrder, right.subthreadOrder));
}

function orderedSiblings(trays: TrayProjection, key: string, prepared: Pick<ProjectionIndex, "threadsByIdentity">): SiblingBucket | undefined {
  const bucket = trays.childrenByParent.get(key);
  if (!bucket || bucket.nativePositions) return bucket;
  const rows = bucket.keys.map((id) => prepared.threadsByIdentity.get(id)!);
  const ordered = sortSubthreadSummaries(prepared.threadsByIdentity.get(key) ?? {}, rows);
  bucket.keys = ordered.map(threadKey);
  bucket.nativePositions = new Map();
  for (const [position, row] of ordered.entries()) {
    if (!navigationIdentity(row).ownerInstanceId) bucket.nativePositions.set(bucket.keys[position]!, bucket.nativePositions.size);
  }
  return bucket;
}

function readTrayProjection(index: NavigationQueryIndex, snapshot: CertifiedSnapshot,
  prepared: ProjectionIndex, onWork?: NavigationProjectionWork): TrayProjection | undefined {
  if (snapshot.trays) return snapshot.trays;
  let bytes = 192 * index.threads.length + 256;
  if (bytes > (snapshot.trayBudget ?? MAX_TRAY_PROJECTION_BYTES)) return undefined;
  onWork?.("tray-index", index.threads.length);
  const childrenByParent = new Map<string, SiblingBucket>();
  for (const thread of index.threads) {
    if (!isOrdinaryThread(thread)) continue;
    const key = childParentKey(thread, prepared.parentCandidates);
    if (!key) continue;
    const id = threadKey(thread);
    const children = childrenByParent.get(key);
    bytes += 2 * (id.length + (children ? 0 : key.length));
    if (children) children.keys.push(id);
    else childrenByParent.set(key, { keys: [id] });
  }
  if (bytes > (snapshot.trayBudget ?? MAX_TRAY_PROJECTION_BYTES)) return undefined;
  return snapshot.trays = { childrenByParent, directories: new WeakMap(), indexBytes: bytes, bytes };
}

function scopedTrayProjection(trays: TrayProjection, directory: NavigationDirectorySummary,
  index: NavigationQueryIndex, prepared: ProjectionIndex, budget: number, onWork?: NavigationProjectionWork): ScopedTrayProjection {
  const existing = trays.directories.get(directory);
  if (existing) return existing;
  const { threadsByLegacyKey, parentCandidates } = prepared;
  const memberList = directoryMemberThreads(directory, threadsByLegacyKey);
  const members = new Set(memberList);
  const counts = buildChildCounts(members, prepared, onWork);
  const [descriptor] = buildDirectoryRows({ snapshot: { ...index, directories: [directory] }, threadsByLegacyKey, parentCandidates });
  const now = indexNow(index);
  const { detachedSettled, settledChildCounts, detachedSnoozed, snoozedChildCounts } =
    descriptor?.settledRootCount || descriptor?.snoozedRootCount
      ? (() => {
        const parentOf = directoryParentResolver(memberList, parentCandidates);
        return collectDetachedSections(memberList, parentOf, directoryThreadSections(memberList, parentOf, now));
      })()
      : {
          detachedSettled: EMPTY_DETACHED_SETTLED,
          settledChildCounts: EMPTY_SETTLED_CHILD_COUNTS,
          detachedSnoozed: EMPTY_DETACHED_SNOOZED,
          snoozedChildCounts: EMPTY_SNOOZED_CHILD_COUNTS,
        };
  const keys = new Set<string>();
  for (const thread of members) {
    keys.add(metadataThreadKey(thread));
    if (keys.size > NAVIGATION_METADATA_DEPENDENCY_MAX_KEYS) break;
  }
  const dependencyKeys = keys.size <= NAVIGATION_METADATA_DEPENDENCY_MAX_KEYS ? [...keys].sort() : undefined;
  if (dependencyKeys) Object.freeze(dependencyKeys);
  freezeSnapshot(descriptor);
  const result = {
    members, counts, descriptor: descriptor!, dependencyKeys,
    detachedSettled, settledChildCounts, detachedSnoozed, snoozedChildCounts,
  };
  // A thread can be a member of several projects. Charge each cached
  // membership and its dependency key to the scope that retains it.
  let bytes = 512 + 128 * (directory.threadKeys.length + detachedSettled.size + settledChildCounts.size
    + detachedSnoozed.size + snoozedChildCounts.size);
  if (trays.bytes + bytes <= budget) for (const key of directory.threadKeys) bytes += 2 * key.length;
  if (trays.bytes + bytes <= budget) {
    trays.directories.set(directory, result);
    trays.bytes += bytes;
  }
  return result;
}

function buildProjectionIndex(index: NavigationQueryIndex, onWork?: NavigationProjectionWork, includeChildCounts = true): ProjectionIndex {
  onWork?.("index", index.threads.length);
  const checkoutProjects = new Map<string, NavigationDirectorySummary>();
  const workspaceProjects = new Map<string, NavigationDirectorySummary>();
  const foldedProjects = new Map<string, NavigationDirectorySummary>();
  const caseProjects = new Map<string, NavigationDirectorySummary>();
  const directoryPositionsByPath = new Map<string, number[]>();
  const threadsByLegacyKey = buildThreadsByLegacyKey(index);
  const mountedDirectoryKeys = potentialRemoteCheckoutHomes(index.directories, index.threads);
  for (const [position, directory] of index.directories.entries()) {
    if (directory.path) {
      const positions = directoryPositionsByPath.get(directory.path);
      if (positions) positions.push(position);
      else directoryPositionsByPath.set(directory.path, [position]);
    }
    if (directory.threadKeys.some((key) => threadsByLegacyKey.get(key)?.federation)) mountedDirectoryKeys.add(directory.key);
    if (directory.checkoutPaths) {
      for (const key of directory.threadKeys) checkoutProjects.set(key, directory);
    }
    // The owner has already collapsed allowed scratch roots in Directories.
    if (directory.kind === "workspace") {
      for (const key of directory.threadKeys) workspaceProjects.set(key, directory);
    }
    for (const key of index.worktreeProjectAliases?.[directory.key] ?? []) foldedProjects.set(key, directory);
    const caseAliases = index.directoryCaseAliases?.[directory.key];
    if (caseAliases) {
      caseProjects.set(directory.key, directory);
      for (const key of caseAliases) caseProjects.set(key, directory);
    }
  }
  if (foldedProjects.size || caseProjects.size) {
    for (const thread of index.threads) {
      const primary = thread.linkedDirectories[0];
      if (!primary || thread.federation) continue;
      const project = (caseProjects.size ? caseProjects.get(classifyDirectory(primary).key) : undefined)
        ?? foldedProjects.get(`directory:${canonicalizeNavigationPath(primary.path)}`);
      if (project) checkoutProjects.set(buildThreadIdentityKey(thread.source, thread.id), project);
    }
  }
  const localPositionByLegacyKey = new Map<string, number>();
  for (let position = 0; position < index.threads.length; position++) {
    const thread = index.threads[position]!;
    if (!thread.federation) {
      localPositionByLegacyKey.set(buildThreadIdentityKey(thread.source, thread.id), position);
    }
  }
  const maps = {
    threadsByIdentity: new Map(index.threads.map((thread) => [threadKey(thread), thread])),
    threadsByLegacyKey,
    directoryPositionsByPath,
    mountedDirectoryKeys,
    localPositionByLegacyKey,
    parentCandidates: buildParentCandidates(index),
    repositories: repositoryIdentitiesByPath(index),
    checkoutProjects,
    workspaceProjects,
  };
  return { ...maps, ...buildSidebarFiling(index, maps), ...(includeChildCounts ? buildChildCounts(index.threads, maps, onWork)
    : { childCountByParent: new Map<string, number>(), viewerChildCountByParent: new Map<string, number>() }) };
}

/** Code vocabulary only: a reason never carries a thread ID, title or path. */
export type NavigationAnchorMissingReason =
  | "not-indexed"
  | "other-owner"
  | "archived"
  | "directory-not-indexed"
  | "other-directory"
  | "child"
  | "pinned"
  | "unpinned"
  | "settled"
  | "unsettled"
  | "snoozed"
  | "unsnoozed"
  | "filtered"
  | "ref-mismatch";

/**
 * Why an anchor is absent from the query it was resolved against, judged by
 * the same index and membership rules the projection used. `ref-mismatch`
 * means the row passes every directory membership rule and still did not
 * match: an identity disagreement between viewer and owner, not a change.
 */
export function explainMissingNavigationAnchor(params: {
  index: NavigationQueryIndex;
  request: NavigationQueryRequest;
}): NavigationAnchorMissingReason {
  const { anchor, query } = params.request;
  if (anchor?.kind !== "thread") {
    return anchor && !params.index.directories.some((directory) => directory.key === anchor.key)
      ? "directory-not-indexed" : "filtered";
  }
  const thread = params.index.threads.find((candidate) => threadKey(candidate) === identityKey(anchor.ref));
  if (!thread) {
    const sameId = params.index.threads.filter((candidate) => candidate.source === anchor.ref.backend && candidate.id === anchor.ref.threadId);
    // A local row named by this owner's own instance ID is one identity
    // spelled two ways, not a row that belongs to another owner.
    if (anchor.ref.ownerInstanceId && anchor.ref.ownerInstanceId === params.index.localInstanceId
      && sameId.some((candidate) => !navigationIdentity(candidate).ownerInstanceId)) return "ref-mismatch";
    return sameId.length ? "other-owner" : "not-indexed";
  }
  // Directory membership ignores archive state, so it names only filtered queries.
  if (query.kind !== "directory") return thread.archivedAt !== undefined ? "archived" : "filtered";
  const directory = params.index.directories.find((candidate) => candidate.key === query.directoryKey);
  if (!directory) return "directory-not-indexed";
  const threadsByLegacyKey = buildThreadsByLegacyKey(params.index);
  if (!directory.threadKeys.some((key) => threadsByLegacyKey.get(key) === thread)) return "other-directory";
  const members = directoryMemberThreads(directory, threadsByLegacyKey);
  const parentOf = directoryParentResolver(members, buildParentCandidates(params.index));
  const splitSettled = query.settled !== undefined;
  const splitSnoozed = query.snoozed !== undefined;
  const sections = splitSettled || splitSnoozed
    ? directoryThreadSections(members, parentOf, indexNow(params.index)) : undefined;
  if (query.settled === "exclude" && sections?.inSettled(thread)) return "settled";
  if (query.settled === "only" && !sections?.inSettled(thread)) return "unsettled";
  if (query.snoozed === "exclude" && sections?.inSnoozed(thread)) return "snoozed";
  if (query.snoozed === "only" && !sections?.inSnoozed(thread)) return "unsnoozed";
  const parent = sections ? sections.displayParent(thread, { splitSettled, splitSnoozed }) : parentOf(thread);
  if (parent) {
    return query.disclosedParentThreadKeys?.includes(buildThreadIdentityKey(parent.backend, parent.threadId))
      ? "ref-mismatch" : "child";
  }
  if (query.roots === "unpinned" && thread.pinnedRank !== undefined) return "pinned";
  if (query.roots === "pinned" && thread.pinnedRank === undefined) return "unpinned";
  return "ref-mismatch";
}

function projectionMetadataDependencies(params: {
  index: NavigationQueryIndex;
  request: NavigationQueryRequest;
  selectedThreads: readonly NavigationThreadSummary[];
  countsThreads: readonly NavigationThreadSummary[];
  descriptor: NavigationDirectorySummary | undefined;
  threadsByLegacyKey: ReadonlyMap<string, NavigationThreadSummary>;
  scopedTray?: ScopedTrayProjection;
}): NavigationMetadataDependencies | undefined {
  const { index, request, selectedThreads, countsThreads, descriptor, threadsByLegacyKey } = params;
  const { kind } = request.query;
  if (index.coverage?.state !== "complete") return undefined;
  const viewer = request.inventory === "viewer";
  const ownerSidebar = !viewer && request.consumer === "main-sidebar";
  if (kind !== "directory" && kind !== "exact" && kind !== "children"
    && !(viewer && kind === "directory-index")) return undefined;
  if (!viewer && !ownerSidebar) return undefined;

  // Count dependencies include off-page members and selection descriptors.
  // Working-state chips only depend on rows this query can actually return.
  let threadKeys = params.scopedTray?.dependencyKeys;
  if (!threadKeys) {
    // Every row in a scoped tray belongs to its descriptor. A cached scope
    // without a complete set already exceeded the proof's admission limit.
    if (params.scopedTray) return undefined;
    const descriptorDirectories = kind === "directory-index" ? index.directories : descriptor ? [descriptor] : [];
    const dependencies = new Set([...selectedThreads, ...countsThreads,
      ...descriptorDirectories.flatMap((directory) => directoryMemberThreads(directory, threadsByLegacyKey))]);
    threadKeys = [...new Set([...dependencies].map(metadataThreadKey))].sort();
  }
  const prKeys = new Set<string>();
  const workingStatePaths = new Set<string>();
  // Count descriptors do not display PRs, and peer previews cannot prove
  // raw attachment absence. Only local viewer proofs can name raw keys.
  const prKeysComplete = selectedThreads.every((thread) => !thread.federation && (viewer || !thread.prs?.length));
  if (viewer && prKeysComplete) {
    for (const thread of selectedThreads) for (const pr of thread.prs ?? []) prKeys.add(buildPullRequestStatusKey(pr));
  }
  if (ownerSidebar) for (const thread of selectedThreads) {
    const path = navigationWorkingStatePath(thread);
    if (path) workingStatePaths.add(path);
  }
  return readNavigationMetadataDependencies({ version: 1, threadKeys, prKeys: [...prKeys].sort(),
    ...(prKeysComplete ? { prKeysComplete: true } : {}),
    ...(ownerSidebar ? { workingStatePaths: [...workingStatePaths].sort() } : {}) });
}

function childRowMetadataDependencies(params: {
  index: NavigationQueryIndex;
  request: NavigationQueryRequest;
  selectedThreads: readonly NavigationThreadSummary[];
}): NavigationMetadataDependencies | undefined {
  const { index, request, selectedThreads } = params;
  if (request.query.kind !== "children" || request.consumer !== "main-sidebar"
    || index.coverage?.state !== "complete" || !selectedThreads.length) return undefined;
  const viewer = request.inventory === "viewer";
  const threadKeys = [...new Set(selectedThreads.map(metadataThreadKey))].sort();
  const prKeys = new Set<string>();
  const workingStatePaths = new Set<string>();
  const prKeysComplete = selectedThreads.every((thread) => !thread.federation && (viewer || !thread.prs?.length));
  if (viewer && prKeysComplete) {
    for (const thread of selectedThreads) for (const pr of thread.prs ?? []) prKeys.add(buildPullRequestStatusKey(pr));
  }
  for (const thread of selectedThreads) {
    if (viewer && thread.federation) continue;
    const path = navigationWorkingStatePath(thread);
    if (path) workingStatePaths.add(path);
  }
  return readNavigationMetadataDependencies({ version: 1, threadKeys, prKeys: [...prKeys].sort(),
    ...(prKeysComplete ? { prKeysComplete: true } : {}),
    workingStatePaths: [...workingStatePaths].sort() });
}

function collectionDirectoryGitProof(params: {
  selected: readonly NavigationThreadSummary[];
  descriptors: readonly NavigationDirectorySummary[];
  index: NavigationQueryIndex;
  projection: ProjectionIndex;
}): NavigationDirectoryGitProof | undefined {
  // Bound optional work as well as the wire representation. Large collections
  // keep ordinary invalidation. A truncated list can never exclude a write.
  const { selected, descriptors, index, projection } = params;
  if (selected.length > 512 || descriptors.length > DIRECTORY_GIT_PROOF_MAX_KEYS) return undefined;
  const dirs = new Map<NavigationDirectorySummary, "descriptor" | "repository">();
  const paths = new Set<string>();
  let remainingLinks = 512;
  for (const dir of descriptors) dirs.set(dir, "descriptor");
  for (const thread of selected) {
    if (thread.federation) continue;
    const checkout = checkoutProjectForThread(thread, projection.checkoutProjects);
    if (checkout && !dirs.has(checkout)) dirs.set(checkout, "repository");
    remainingLinks -= thread.linkedDirectories.length;
    if (dirs.size > DIRECTORY_GIT_PROOF_MAX_KEYS || remainingLinks < 0) return undefined;
    for (const link of thread.linkedDirectories) {
      const descriptor = classifyDirectory(link);
      if (descriptor.kind !== "directory") continue;
      paths.add(link.path);
      if (descriptor.path) paths.add(descriptor.path);
      if (paths.size > 64) return undefined;
    }
  }
  return finishDirectoryGitProof(index, projection.directoryPositionsByPath, dirs, paths);
}

function finishDirectoryGitProof(index: NavigationQueryIndex, directoryPositionsByPath: ReadonlyMap<string, readonly number[]>,
  dirs: Map<NavigationDirectorySummary, "descriptor" | "repository">, paths: ReadonlySet<string>,
  checkouts?: ReadonlyMap<string, string>): NavigationDirectoryGitProof | undefined {
  // Mirror both path lookups in withRepositoryIdentities, even for a
  // checkout whose first origin may be added after this page is served.
  for (const path of paths) {
    for (const position of directoryPositionsByPath.get(path) ?? []) {
      const dir = index.directories[position]!;
      if (!dirs.has(dir)) dirs.set(dir, "repository");
      if (dirs.size > DIRECTORY_GIT_PROOF_MAX_KEYS) return undefined;
    }
  }
  const entries = new Map(checkouts);
  for (const [dir, part] of dirs) {
    if (!dir.key || dir.key.length > DIRECTORY_GIT_PROOF_MAX_KEY_LENGTH) return undefined;
    const revisions = navigationDirectoryGitRevisions(dir.gitStatus);
    if (!revisions) return undefined;
    const previous = entries.get(dir.key);
    if (previous !== undefined && previous !== revisions[part]) return undefined;
    entries.set(dir.key, revisions[part]);
  }
  const directories: Array<readonly [string, string]> = [];
  for (const [key, revision] of entries) {
    directories.push(Object.freeze([key, revision] as const));
    const source = index.worktreeRepositorySources?.[key];
    if (source) {
      if (!source.repositoryRevision || source.key.length > DIRECTORY_GIT_PROOF_MAX_KEY_LENGTH) return undefined;
      directories.push(Object.freeze([source.key, source.repositoryRevision] as const));
    }
    if (directories.length > DIRECTORY_GIT_PROOF_MAX_KEYS) return undefined;
  }
  directories.sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0);
  return Object.freeze({ version: 1, directories: Object.freeze(directories) });
}

function attentionGitInputs(thread: NavigationThreadSummary, checkout: NavigationDirectorySummary | undefined,
  revisions: Map<NavigationDirectorySummary, string | undefined>): AttentionGitInputs | undefined {
  const paths = new Set<string>();
  for (const link of thread.federation ? [] : thread.linkedDirectories) {
    const descriptor = classifyDirectory(link);
    if (descriptor.kind !== "directory") continue;
    paths.add(link.path);
    if (descriptor.path) paths.add(descriptor.path);
    if (paths.size > 64) return undefined;
  }
  const checkouts = new Map<string, string>();
  if (checkout) {
    if (!checkout.key || checkout.key.length > DIRECTORY_GIT_PROOF_MAX_KEY_LENGTH) return undefined;
    if (!revisions.has(checkout)) revisions.set(checkout, navigationDirectoryGitRevisions(checkout.gitStatus)?.repository);
    const revision = revisions.get(checkout);
    if (revision === undefined) return undefined;
    checkouts.set(checkout.key, revision);
  }
  return { paths, links: thread.federation ? 0 : thread.linkedDirectories.length, checkouts };
}

function* attentionRowInputs(threads: readonly NavigationThreadSummary[]): Iterable<NavigationAttentionRowEdit> {
  for (const [position, row] of threads.entries()) yield { row, position };
}

/** Retained Attention pages keep their selected rank order and project only
 * changed records. The full projector remains the fallback for other queries. */
export function projectRetainedAttention(params: {
  index: NavigationQueryIndex;
  request: NavigationQueryRequest;
  order?: NavigationAttentionOrder;
  deferPullRequests: boolean;
  previous?: { rows: NavigationAttentionPageRows; changed: ReadonlyMap<string, NavigationAttentionRowEdit> };
  onMembership?: (rows: number) => void;
}): { rows: NavigationAttentionPageRows; materialization: NavigationQueryMaterialization; directoryGitProof?: NavigationDirectoryGitProof } | undefined {
  const { index, request, order, previous } = params;
  const query = request.query;
  if (query.kind !== "lens" || query.lens !== "attention" || query.roots || request.consumer !== "main-sidebar") return undefined;
  const snapshot = snapshots.get(index);
  const needsGitProof = Boolean(snapshot && index.coverage?.state === "complete"
    && (request.inventory !== "viewer" || snapshot.rowOwners?.length === 0));
  // Share hash work while projecting this observation. Only the key and
  // repository revision enter a retained page.
  const checkoutRevisions = new Map<NavigationDirectorySummary, string | undefined>();
  const projection = snapshot?.acceleration.projection ?? buildProjectionIndex(index);
  if (projection.threadsByIdentity.size !== index.threads.length) return undefined;
  const retained = previous?.rows.fork();
  const initial: AttentionPageRow[] = [];
  const inSettled = sidebarSettledResolver(projection);
  const reactions = normalizeNavigationReactionFilter(query.reactions);
  const filter = lensTextFilter(query);
  const inputs = previous ? previous.changed.values() : attentionRowInputs(index.threads);
  params.onMembership?.(previous?.changed.size ?? index.threads.length);
  for (const { row: thread, position: inputOrder } of inputs) {
    const key = threadKey(thread);
    if (!isOrdinaryThread(thread) || !inLensBeforeReactions(thread, query, index, inSettled, filter)
      || !passesNavigationReactionFilter(thread.reactions, reactions)) {
      retained?.set(key, undefined);
      continue;
    }
    const parent = parentIdentity(thread, projection.parentCandidates);
    const parentOwner = thread.parentThreadInstanceId ?? parent?.ownerInstanceId;
    const checkoutProject = checkoutProjectForThread(thread, projection.checkoutProjects);
    const deferred = params.deferPullRequests && !thread.federation && Boolean(thread.prs?.length);
    const row: AttentionPageRow = {
      parent, deferred, updatedAt: thread.updatedAt ?? 0, inputOrder,
      rank: order?.members.get(navigationAttentionIdentity(thread))?.rank,
      git: needsGitProof ? attentionGitInputs(thread, checkoutProject, checkoutRevisions) : undefined,
      row: projectNavigationRow({
        childCount: (projection.childCountByParent.get(key) ?? 0) - (projection.filedChildren.get(key) ?? 0),
        viewerChildCount: request.inventory === "viewer" && navigationIdentity(thread).ownerInstanceId
          ? (projection.viewerChildCountByParent.get(key) ?? 0) - (projection.filedViewerChildren.get(key) ?? 0) : undefined,
        needsInput: threadNeedsInput(thread, index),
        hasOpenQuestion: threadHasOpenQuestion(thread, index),
        repositories: projection.repositories, checkoutProject,
        thread: parentOwner && !thread.parentThreadInstanceId ? { ...thread, parentThreadInstanceId: parentOwner } : thread,
        omitPullRequests: deferred,
      }),
    };
    if (retained) retained.set(key, row);
    else initial.push(row);
  }
  const rows = retained ?? NavigationAttentionPageRows.from(initial);
  const git = needsGitProof ? rows.gitInputs : undefined;
  const directoryGitProof = git && finishDirectoryGitProof(index, projection.directoryPositionsByPath, new Map(), git.paths, git.checkouts);
  const counts = snapshot?.counts ?? countsForThreads(index.threads, { index, inSettled });
  if (snapshot) snapshot.counts = counts;
  return { rows, directoryGitProof,
    materialization: { coverage: index.coverage ?? { state: "complete" },
      counts: { ...counts }, directories: [], entries: [],
      queryKey: navigationQueryKey(request) } };
}

/** Per-generation provenance for private sidebar materializations. Weak keys
 * keep a retained cursor from holding its source inventory alive. */
export type NavigationEntrySources = {
  geometry?: WeakRef<object>;
  lensOrder?: symbol;
  orderedEntries?: NavigationQueryEntry[];
  entries: WeakMap<NavigationThreadSummary, NavigationQueryEntry>;
};

export function projectNavigationQuery(params: {
  index: NavigationQueryIndex;
  request: NavigationQueryRequest;
  attentionOrder?: NavigationAttentionOrder;
  onIndexWork?: NavigationProjectionWork;
  deferPullRequests?: boolean;
  includeDirectoryGitProof?: boolean;
  entrySources?: NavigationEntrySources;
  previousSources?: NavigationEntrySources;
}): NavigationQueryMaterialization & {
  directoryGitProof?: NavigationDirectoryGitProof;
  childRowDependencies?: NavigationMetadataDependencies;
} {
  const query = params.request.query;
  const threadLink = isThreadLinkNavigationQuery(params.request);
  const inventory = params.request.inventory ?? "owner";
  if (query.kind === "model-inventory") {
    const owned = params.index.threads.filter((thread) => isStarMapOwnerThread(thread)
      && (!params.request.backend || params.request.backend === "all" || params.request.backend === thread.source));
    return { coverage: params.index.coverage ?? { state: "complete" }, counts: countsForThreads(owned, { index: params.index }), directories: [], entries: [], modelGroups: buildModelInventory(owned), queryKey: navigationQueryKey(params.request) };
  }
  const snapshot = snapshots.get(params.index);
  const onWork = params.onIndexWork ?? snapshot?.onWork;
  const prepared = snapshot?.acceleration.projection ?? buildProjectionIndex(params.index, onWork, false);
  const { threadsByIdentity, threadsByLegacyKey, parentCandidates, repositories, checkoutProjects, workspaceProjects } = prepared;
  const scopedDirectory = queryDirectory({ query, index: params.index, threadsByLegacyKey });
  const trays = query.kind === "children" && snapshot?.acceleration.projection
    ? readTrayProjection(params.index, snapshot, prepared, onWork) : undefined;
  const scopedTray = trays && scopedDirectory
    ? scopedTrayProjection(trays, scopedDirectory, params.index, prepared, snapshot?.trayBudget ?? MAX_TRAY_PROJECTION_BYTES, onWork) : undefined;
  const scopedMembers = scopedTray?.members ?? (scopedDirectory ? new Set(directoryMemberThreads(scopedDirectory, threadsByLegacyKey)) : undefined);
  // The Pins page can keep the same query when Settled appears. A pinned
  // root cannot be in Settled, so each directly settled child leaves its tray.
  const pinnedSettledChildCounts = query.kind === "directory" && query.roots === "pinned" && query.settled === undefined
    ? new Map<string, number>() : undefined;
  const { childCountByParent, viewerChildCountByParent } = scopedTray?.counts ?? (scopedMembers
    ? buildChildCounts(scopedMembers, prepared, onWork, pinnedSettledChildCounts)
    : snapshot?.acceleration.projection ?? buildChildCounts(params.index.threads, prepared, onWork));
  const lensRootOf = query.kind === "lens" && query.roots
    ? lensRootResolver(prepared) : undefined;
  // Stable row patches transfer the projection maps only while directory geometry
  // is unchanged. A new inventory or an uncertified input must establish fresh provenance.
  const entrySources = snapshot?.acceleration.projection && params.entrySources;
  if (entrySources) entrySources.geometry = new WeakRef(prepared);
  const previousSources = entrySources && params.previousSources?.geometry?.deref() === prepared ? params.previousSources : undefined;
  // A reaction edit keeps the lens order, so an emoji-filtered lens cannot
  // reuse the previous membership.
  const previousOrder = query.kind === "lens" && (query.lens === "inbox" || query.lens === "recents")
    && !normalizeNavigationReactionFilter(query.reactions)
    && previousSources && previousSources.lensOrder === snapshot?.lensOrder && threadsByIdentity.size === params.index.threads.length
    ? previousSources.orderedEntries : undefined;
  const now = indexNow(params.index);
  const directoryMembers = query.kind === "directory" || (query.kind === "exact" && query.ancestryScope === "directory")
    ? directoryMemberThreads(scopedDirectory, threadsByLegacyKey)
    : undefined;
  const directoryParentOf = directoryMembers ? directoryParentResolver(directoryMembers, parentCandidates) : undefined;
  const splitDirectorySettled = query.kind === "directory" ? query.settled !== undefined : true;
  const splitDirectorySnoozed = query.kind === "directory" ? query.snoozed !== undefined : true;
  const directorySections = directoryMembers && directoryParentOf
    && ((query.kind === "directory" && (query.settled !== undefined || query.snoozed !== undefined))
      || (query.kind === "exact" && query.ancestryScope === "directory"))
    ? directoryThreadSections(directoryMembers, directoryParentOf, now) : undefined;
  const uncachedDetached = query.kind === "children"
    && (query.settled === "exclude" || query.snoozed === "exclude") && !scopedTray && scopedMembers
    ? (() => {
      const memberList = [...scopedMembers];
      onWork?.("children", memberList.length);
      const parentOf = directoryParentResolver(memberList, parentCandidates);
      return collectDetachedSections(memberList, parentOf, directoryThreadSections(memberList, parentOf, now));
    })()
    : undefined;
  const selectedThreads = previousOrder ? previousOrder.map(({ row }) => threadsByIdentity.get(identityKey(row.ref))!) : selectQueryThreads({
    filedThreads: prepared.filedThreads,
    query,
    index: params.index,
    threadsByIdentity,
    threadsByLegacyKey,
    parentCandidates,
    checkoutProjects,
    workspaceProjects,
    lensRootOf,
    trayMembers: scopedMembers,
    detachedSettled: scopedTray?.detachedSettled ?? uncachedDetached?.detachedSettled,
    detachedSnoozed: scopedTray?.detachedSnoozed ?? uncachedDetached?.detachedSnoozed,
    directoryMembers,
    directoryParentOf,
    directorySections,
    trays,
    onWork,
  });
  if (((query.kind === "lens" && query.lens === "attention")
    || (query.kind === "star-map" && query.filters.attention === "include")) && params.attentionOrder) {
    const members = params.attentionOrder.members;
    selectedThreads.sort((left, right) => {
      if (query.kind === "star-map") {
        if ((left.pinnedRank !== undefined) !== (right.pinnedRank !== undefined)) return left.pinnedRank !== undefined ? -1 : 1;
        if (left.pinnedRank !== undefined && right.pinnedRank !== undefined) return comparePinnedThreads(left, right);
      }
      return (members.get(navigationAttentionIdentity(right))?.rank ?? 0)
        - (members.get(navigationAttentionIdentity(left))?.rank ?? 0);
    });
  }
  if (query.kind === "messaging-projects") {
    const eligibleKeys = new Set(selectedThreads.map(threadKey));
    const eligibleByLegacyKey = new Map([...threadsByLegacyKey].filter(([, thread]) => eligibleKeys.has(threadKey(thread))));
    let sourceDirectories = params.index.directories;
    if (query.scratchpadFirst) {
      const scratchpads = sourceDirectories.filter((directory) => directory.kind === "workspace")
        .sort((left, right) => (right.latestUpdatedAt ?? 0) - (left.latestUpdatedAt ?? 0) || left.key.localeCompare(right.key));
      if (scratchpads.length > 1) {
        sourceDirectories = [{ ...scratchpads[0]!, threadKeys: [...new Set(scratchpads.flatMap((directory) => directory.threadKeys))] },
          ...sourceDirectories.filter((directory) => directory.kind !== "workspace")];
      }
    }
    const filter = query.filter?.trim().toLowerCase();
    const directories = buildDirectoryRows({ snapshot: { ...params.index, directories: sourceDirectories }, threadsByLegacyKey: eligibleByLegacyKey, parentCandidates })
      .filter((directory) => !filter || [directory.key, directory.label, directory.path,
        query.scratchpadFirst && directory.kind === "workspace" ? SCRATCH_WORKSPACE_LABEL : undefined]
        .some((value) => value?.toLowerCase().includes(filter)))
      .sort((left, right) => (query.scratchpadFirst ? Number(right.kind === "workspace") - Number(left.kind === "workspace") : 0)
        || (right.latestUpdatedAt ?? 0) - (left.latestUpdatedAt ?? 0) || left.label.localeCompare(right.label));
    return { coverage: params.index.coverage ?? { state: "complete" }, counts: countsForThreads(selectedThreads),
      collectionSize: directories.length, collectionKind: "directories", directories, entries: [], queryKey: navigationQueryKey(params.request) };
  }
  // Attention can include a child while excluding its idle/read parent. Base
  // placement on the current filtered membership, before pagination: such a
  // child needs its own row, but a qualifying parent on a later page must keep
  // its group. Incomplete provider discovery must not hide known active/unread
  // children while their missing or idle parents cannot render. A later index
  // can regroup them. Preserve the actual relationship in row metadata for actions.
  // An emoji-filtered lens is the same: a child can carry the emoji while its
  // parent does not, and filed under that parent it would never render.
  const attentionMemberKeys = query.kind === "lens"
    && (query.lens === "attention" || normalizeNavigationReactionFilter(query.reactions))
    ? new Set(selectedThreads.map(threadKey)) : undefined;
  // A query that splits out Settled / Snoozed draws a thread filed apart from
  // its tray as its own row, and tells its parent how many children left.
  // Scoped tray queries reuse the cached per-directory counts in O(1).
  const directoryDetached = directorySections && directoryMembers && directoryParentOf
    ? collectDetachedSections(directoryMembers, directoryParentOf, directorySections) : undefined;
  const settledChildCounts: ReadonlyMap<string, number> = query.kind === "children" && query.settled === "exclude"
    ? scopedTray?.settledChildCounts ?? uncachedDetached?.settledChildCounts ?? EMPTY_SETTLED_CHILD_COUNTS
    : directoryDetached && (splitDirectorySettled || (query.kind === "directory" && query.snoozed === "only"))
      ? directoryDetached.settledChildCounts
      : EMPTY_SETTLED_CHILD_COUNTS;
  const snoozedChildCounts: ReadonlyMap<string, number> = query.kind === "children" && query.snoozed === "exclude"
    ? scopedTray?.snoozedChildCounts ?? uncachedDetached?.snoozedChildCounts ?? EMPTY_SNOOZED_CHILD_COUNTS
    : directoryDetached && splitDirectorySnoozed
      ? directoryDetached.snoozedChildCounts
      : EMPTY_SNOOZED_CHILD_COUNTS;
  const homeProjects = query.kind === "group-members"
    ? buildHomeProjects(params.index.directories, threadsByLegacyKey) : undefined;
  // Exact metadata batches can contain only some mounted siblings. Keep the
  // native parent's complete order as a scalar, without exporting its full
  // subthreadOrder collection or depending on viewer pin summaries.
  const siblingOrders = new Map<string, number>();
  if (inventory === "owner" && query.kind === "exact" && !threadLink) {
    const parents = new Map<string, NavigationThreadSummary>();
    for (const thread of selectedThreads) {
      const parent = parentIdentity(thread, parentCandidates);
      if (navigationIdentity(thread).ownerInstanceId || !parent || parent.ownerInstanceId) continue;
      const parentThread = threadsByIdentity.get(identityKey(parent));
      if (parentThread) parents.set(identityKey(parent), parentThread);
    }
    const indexed = parents.size && snapshot?.acceleration.projection
      ? readTrayProjection(params.index, snapshot, prepared, onWork) : undefined;
    if (indexed) {
      for (const thread of selectedThreads) {
        const parent = childParentKey(thread, parentCandidates);
        if (!parent || !parents.has(parent)) continue;
        const id = threadKey(thread);
        const position = orderedSiblings(indexed, parent, prepared)?.nativePositions?.get(id);
        if (position !== undefined) siblingOrders.set(id, position);
      }
    } else if (parents.size) {
      const siblings = new Map<string, NavigationThreadSummary[]>();
      for (const thread of params.index.threads) {
        if (!isOrdinaryThread(thread) || navigationIdentity(thread).ownerInstanceId) continue;
        const parent = parentIdentity(thread, parentCandidates);
        const key = parent && identityKey(parent);
        if (!key || !parents.has(key)) continue;
        const children = siblings.get(key) ?? [];
        children.push(thread);
        siblings.set(key, children);
      }
      for (const [key, children] of siblings) {
        sortSubthreadSummaries(parents.get(key)!, children).forEach((thread, order) => siblingOrders.set(threadKey(thread), order));
      }
    }
  }
  const pullRequestPositions: number[] = [];
  const omitPullRequests = threadLink || (query.kind === "group-members" && query.membershipOnly)
    || query.kind === "directory-index" || query.kind === "star-map-geometry";
  const activeTray = query.kind === "lens" || (query.kind === "exact" && query.settled === "exclude")
    || (query.kind === "children" && query.settled === "exclude" && !query.directoryKey);
  // The selected row and remote child pages can also supply the live row's
  // disclosure count, independently of the page owning lens membership.
  const activeChildCount = activeTray || (params.request.consumer === "main-sidebar"
    && ((query.kind === "exact" && !query.ancestryScope) || (query.kind === "children" && !query.directoryKey)));
  // A filtered project draws each match as its own row with no tray: a tray
  // would list children the filter left out, or a match a second time.
  const flatDirectory = query.kind === "directory" && normalizeNavigationThreadFilter(query.threadFilter) !== undefined;
  const entries = selectedThreads.map((thread, index): NavigationQueryEntry => {
    const defer = params.deferPullRequests && !omitPullRequests && !thread.federation && Boolean(thread.prs?.length);
    if (defer) pullRequestPositions.push(index);
    const parent = parentIdentity(thread, parentCandidates);
    const placementParent = flatDirectory ? undefined : parent && ((activeTray && prepared.filedThreads.has(identityKey(parent)))
      || (attentionMemberKeys && !attentionMemberKeys.has(identityKey(parent))))
      ? undefined
      : directoryParentOf
        ? (directorySections
          ? directorySections.displayParent(thread, { splitSettled: splitDirectorySettled, splitSnoozed: splitDirectorySnoozed })
          : directoryParentOf(thread))
      : query.kind === "exact" && query.includeAncestry
      ? availableParentIdentity(thread, parentCandidates, params.index.coverage) : parent;
    const identity = threadKey(thread);
    const childCount = flatDirectory ? 0
      : (childCountByParent.get(identity) ?? 0) - (activeChildCount ? prepared.filedChildren.get(identity) ?? 0 : 0);
    const settledChildCount = settledChildCounts.get(identity)
      ?? (placementParent === undefined ? pinnedSettledChildCounts?.get(identity) : undefined);
    const snoozedChildCount = snoozedChildCounts.get(identity);
    const viewerChildCount = params.request.inventory === "viewer" && navigationIdentity(thread).ownerInstanceId
      ? (viewerChildCountByParent.get(identity) ?? 0) - (activeChildCount ? prepared.filedViewerChildren.get(identity) ?? 0 : 0) : undefined;
    const needsInput = threadNeedsInput(thread, params.index);
    const hasOpenQuestion = threadHasOpenQuestion(thread, params.index);
    const parentOwner = thread.parentThreadInstanceId ?? parent?.ownerInstanceId;
    const homeProject = homeProjects?.get(thread);
    const old = previousSources?.entries.get(thread);
    const row = old && old.row.ordinaryChildCount === childCount && old.row.viewerChildCount === viewerChildCount
      && old.row.settledChildCount === settledChildCount && old.row.snoozedChildCount === snoozedChildCount
      && old.row.needsInput === needsInput && (old.row.hasOpenQuestion === true) === hasOpenQuestion
      && old.row.parentThreadInstanceId === parentOwner
      && isDeepStrictEqual(old.row.homeProject, homeProject) ? old.row : projectNavigationRow({
        childCount, viewerChildCount, settledChildCount, snoozedChildCount, needsInput, hasOpenQuestion, repositories, homeProject,
        thread: parentOwner && !thread.parentThreadInstanceId ? { ...thread, parentThreadInstanceId: parentOwner } : thread,
        checkoutProject: query.kind === "star-map" ? starMapProjectForThread(thread, prepared) : checkoutProjectForThread(thread, checkoutProjects),
        omitPullRequests: omitPullRequests || defer,
      });
    const orderKey = rowOrderKey(index);
    const siblingOrder = siblingOrders.get(identity);
    const attentionRank = params.attentionOrder?.members.get(navigationAttentionIdentity(thread))?.rank;
    const placement: NavigationQueryEntry["placement"] = placementParent ? { kind: "child", parent: placementParent } : { kind: "root" };
    if (placement.kind === "root" && thread.parentThreadId && query.kind === "exact"
      && query.includeAncestry && directoryParentOf) {
      const ancestors: NavigationIdentity[] = [];
      const visited = new Set([thread]);
      let ancestor = directoryParentOf(thread);
      while (ancestor && ancestors.length < 32) {
        const summary = threadsByIdentity.get(identityKey(ancestor));
        if (!summary || visited.has(summary)) break;
        ancestors.push(ancestor);
        visited.add(summary);
        ancestor = directoryParentOf(summary);
      }
      placement.directoryAncestors = ancestors;
    }
    const entry = old && old.row === row && old.orderKey === orderKey && old.siblingOrder === siblingOrder
      && old.attentionRank === attentionRank && isDeepStrictEqual(old.placement, placement) ? old : {
        row, orderKey,
        ...(siblingOrder !== undefined ? { siblingOrder } : {}),
        ...(attentionRank !== undefined ? { attentionRank } : {}),
        placement,
      };
    entrySources?.entries.set(thread, entry);
    return entry;
  });
  if (entrySources && query.kind === "lens" && (query.lens === "inbox" || query.lens === "recents")) {
    entrySources.lensOrder = snapshot!.lensOrder;
    entrySources.orderedEntries = entries;
  }
  const includeDirectories = query.kind === "directory-index"
    || query.kind === "star-map-geometry";
  const countsThreads = query.kind === "directory"
    ? directoryMembers ?? []
    : query.kind === "star-map"
      ? (query.projectKey === undefined ? params.index.threads.filter(isStarMapOwnerThread) : selectedThreads)
      : query.kind === "exact"
      || query.kind === "search"
      || query.kind === "messaging-threads"
      || query.kind === "children"
      || query.kind === "group-members"
      // A split lens counts its own bucket: the Pinned group's collapsed
      // header reports running and unread work inside it alone.
      || (query.kind === "lens" && query.roots !== undefined)
      ? selectedThreads
      : params.index.threads;
  const reactionFacets = sidebarReactionFacets(params.request, params.index, sidebarSettledResolver(prepared));
  const exactDescriptor = query.kind === "exact" && selectedThreads.length && !threadLink
    ? params.index.directories.find((directory) => directory.threadKeys.some((key) => selectedThreads[0] === threadsByLegacyKey.get(key))) : undefined;
  const descriptor = query.kind === "exact" ? exactDescriptor : scopedDirectory;
  const indexThreadFilter = query.kind === "directory-index" ? normalizeNavigationThreadFilter(query.threadFilter) : undefined;
  const directoryMatchCounts = indexThreadFilter ? new Map<string, number>() : undefined;
  const filterInSettled = indexThreadFilter ? sidebarSettledResolver(prepared) : undefined;
  const indexedDirectories = query.kind === "directory-index"
    ? directoryMatchCounts && indexThreadFilter && filterInSettled
      ? selectIndexedDirectories(params.index, query).filter((directory) => {
        // The same members and rule as the project's own filtered query, so a
        // listed project always has a row to show.
        const inSettled = filterInSettled;
        let matches = 0;
        for (const thread of directoryMemberThreads(directory, threadsByLegacyKey)) {
          if (!inSettled(thread) && threadMatchesFilter(thread, indexThreadFilter, params.index)) matches += 1;
        }
        if (matches) directoryMatchCounts.set(directory.key, matches);
        return matches > 0;
      })
      : selectIndexedDirectories(params.index, query)
    : undefined;
  // A scoped page outside all current and potential pin destinations can
  // only gain a checkout match by changing its own descriptor. Include that
  // descriptor in the proof even for empty directories and child trays.
  const isolatedDirectory = (query.kind === "directory" || query.kind === "children")
    && scopedDirectory?.kind === "directory" && scopedDirectory.localAvailability !== "unconfigured"
    && !prepared.mountedDirectoryKeys.has(scopedDirectory.key);
  const directoryGitProof = params.includeDirectoryGitProof && snapshot && params.index.coverage?.state === "complete"
    && params.request.consumer === "main-sidebar"
    && (inventory === "owner" || (snapshot.rowOwners && isolatedDirectory) || (snapshot.rowOwners?.length === 0
      && !(query.kind === "exact" && query.resolveFromOwners)))
    && (query.kind === "directory" || query.kind === "children" || query.kind === "exact" || query.kind === "lens"
      || (inventory === "owner" && query.kind === "group-members") || indexedDirectories)
    ? collectionDirectoryGitProof({ selected: indexedDirectories ? [] : selectedThreads,
        descriptors: indexedDirectories ?? (descriptor ? [descriptor] : []), index: params.index, projection: prepared })
    : undefined;
  const metadataDependencies = threadLink ? undefined : projectionMetadataDependencies({ index: params.index, request: params.request,
    selectedThreads, countsThreads, descriptor, threadsByLegacyKey, scopedTray });
  const childRowDependencies = threadLink ? undefined : childRowMetadataDependencies({ index: params.index, request: params.request,
    selectedThreads });
  return {
    coverage: params.index.coverage ?? { state: "complete" },
    ...(metadataDependencies ? { metadataDependencies } : {}),
    ...(childRowDependencies ? { childRowDependencies } : {}),
    ...(directoryGitProof ? { directoryGitProof } : {}),
    // Both pages count every owner thread, so both can say which providers
    // the owner uses. Provider chips hide while that is a single provider.
    counts: countsThreads === params.index.threads && query.kind === "lens" && snapshot
      ? { ...(snapshot.counts ??= countsForThreads(countsThreads, { index: params.index, inSettled: sidebarSettledResolver(prepared) })) } : countsForThreads(countsThreads, {
      inSettled: sidebarSettledResolver(prepared),
      index: params.index,
      backends: query.kind === "directory-index"
        || (query.kind === "star-map" && query.projectKey === undefined),
      threadStates: query.kind === "directory-index",
    }),
    ...(descriptor ? { selectionDirectory: scopedTray?.descriptor ?? buildDirectoryRows({ snapshot: { ...params.index, directories: [descriptor] },
      threadsByLegacyKey, parentCandidates,
      includeMembershipRevision: query.kind === "exact" && params.request.consumer === "main-sidebar",
    })[0] } : {}),
    // The split's acknowledgment as well as its size: an owner that predates
    // `roots` sets no collection size on a lens page, so the viewer knows to
    // filter that page itself.
    ...(lensRootOf ? { collectionSize: selectedThreads.filter((thread) => lensRootOf(thread) === thread).length } : {}),
    ...(query.kind === "messaging-threads" ? { collectionSize: entries.length } : {}),
    ...(reactionFacets ? { attentionReactionFacets: reactionFacets.attention, lensReactionFacets: reactionFacets.lens } : {}),
    ...(query.kind === "star-map" ? {
      facets: countNavigationStarMapFacets(
        [...new Map(params.index.threads.filter(isStarMapOwnerThread).map((thread) => [threadKey(thread), thread])).values()]
          .map((thread) => starMapSignals(thread, params.index)),
        query.filters,
        normalizeNavigationReactionFilter(query.reactions),
      ),
    } : {}),
    ...(includeDirectories ? { collectionKind: "directories" as const } : {}),
    ...(query.kind === "directory-index" && query.match === "mention" ? { directoryMatch: "mention" as const } : {}),
    directories: query.kind === "star-map-geometry" ? buildProjectGeometry(params.index, prepared)
      : indexedDirectories ? withThreadFilterMatchCounts(buildDirectoryRows({
        snapshot: { ...params.index, directories: indexedDirectories },
        threadsByLegacyKey,
        parentCandidates,
        includeMembershipRevision: params.request.consumer === "main-sidebar",
      }), directoryMatchCounts) : [],
    entries,
    ...(pullRequestPositions.length ? { pullRequestPositions } : {}),
    queryKey: navigationQueryKey(params.request),
  };
}
