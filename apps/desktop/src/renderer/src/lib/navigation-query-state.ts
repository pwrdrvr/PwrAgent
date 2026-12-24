import { retainedPageBudgetDetail } from "@pwragent/shared/contracts/pwf3-domain";
import { WireErrorCode as Code } from "@pwragent/shared/contracts/pwf3";
import { typedNavigationCode } from "../../../shared/navigation-ipc-result";
import {
  legacyOffline, legacyBusy, legacyCursor, legacyContinuation, legacyAnchor, legacyPageKind,
} from "./navigation-legacy-errors";
import { parseThreadIdentityKey, buildThreadIdentityKey } from "@pwragent/shared/contracts/navigation";
import { federatedThreadIdentityKey } from "@pwragent/shared/contracts/federation";
import type { FederationTarget } from "@pwragent/shared/contracts/federation";
import type {
  NavigationIdentity,
  NavigationDetailCollections,
  NavigationThreadSummary,
  NavigationQueryAnchor,
  NavigationQueryEntry,
  NavigationQueryPage,
  NavigationQueryRequest,
  NavigationSelectedDetailResponse,
} from "@pwragent/shared/contracts/navigation";

export function hydrateSelectedCollections(
  thread: NavigationThreadSummary,
  values: NavigationDetailCollections,
): NavigationThreadSummary {
  const { environmentActionRuns, ...collections } = values;
  return {
    ...thread, ...collections,
    ...(environmentActionRuns && thread.codexEnvironmentRuntime ? {
      codexEnvironmentRuntime: { ...thread.codexEnvironmentRuntime, actionRuns: environmentActionRuns },
    } : {}),
  };
}

/** One resource's loaded range; it never represents the owner's population. */
export type NavigationPageState = {
  request: NavigationQueryRequest;
  page?: NavigationQueryPage;
  /** Owner range depth when presentation also retains rows from an earlier observation. */
  ownerRows?: number;
  pendingSequence: number;
  /** Sequence of the read that produced `page` (preserved across cursor continuations of the same generation). */
  acceptedSequence?: number;
  stale: boolean;
  error?: string;
  errorCode?: Code;
  errorDetail?: number;
  /** Exact ancestry cannot supply presentation after a failed authority read. */
  ancestryWithdrawn?: boolean;
  rebaselineRequired?: boolean;
};

/** Exact identity authority is independent of all collection pages. */
export type NavigationSelectionState = {
  ref: NavigationIdentity;
  pendingSequence: number;
  readiness: "loading" | "ready" | "failed";
  detail?: NavigationSelectedDetailResponse;
  /** A canonical event invalidated this detail revision. */
  stale?: boolean;
  error?: string;
  collectionReadiness?: "loading" | "ready" | "failed";
  collectionError?: string;
};

/**
 * Does a completed exact read still authorize this thread's composer?
 *
 * `readiness` describes the read that is in flight, not the authorization the
 * last one produced. A refresh republishes the state as `loading` while
 * retaining `detail` for the same identity, so a predicate written as
 * `readiness === "ready"` withdraws the composer for the width of every
 * revalidation. `ROW_CHANGE_METHODS` admits `turn/started`, `turn/completed`
 * and `navigation/thread/seen`, each of which lands exactly while an operator
 * is typing, and each admission holds the composer disabled for the 250ms
 * coalescing window plus a round trip. The symptom is a composer that flips to
 * `contenteditable="false"` mid-keystroke.
 *
 * `detail` is the authorization, not `readiness`. `selectNavigationIdentity`
 * carries `detail` forward only when the identity key matches, and
 * `useNavigationSelectedDetail` hides a state whose `ref` is not the requested
 * one, so a defined `detail` here always means an exact read completed for
 * exactly this thread. That is the invariant the composer needs — a row can
 * select a thread, but only this exact read can authorize its composer — and
 * revalidating an authorization does not revoke it.
 *
 * Withdrawal stays exact. The owner reports only `ready` or `failed`, so
 * `failed` here is always a completed read that failed, never an in-flight
 * one; a non-`present` identity is the archived, deleted, denied and
 * unresolved cases; and an identity change drops `detail` outright.
 */
export function navigationSelectionAuthorizesComposer(
  state: NavigationSelectionState | undefined,
): boolean {
  return state?.readiness !== "failed"
    && state?.detail?.identity === "present";
}

export function navigationIdentityKey(ref: NavigationIdentity): string {
  return JSON.stringify([ref.ownerInstanceId ?? null, ref.backend, ref.threadId]);
}

const identityKeysByEntries = new WeakMap<NavigationQueryPage["entries"], ReadonlySet<string>>();

/** Metadata acknowledgements can reuse the same immutable entries across pages. */
export function navigationPageContainsIdentity(page: NavigationQueryPage, key: string): boolean {
  let identities = identityKeysByEntries.get(page.entries);
  if (!identities) {
    identities = new Set(page.entries.map(({ row }) => navigationIdentityKey(row.ref)));
    identityKeysByEntries.set(page.entries, identities);
  }
  return identities.has(key);
}

export function navigationIdentitiesEqual(left: NavigationIdentity, right: NavigationIdentity): boolean {
  return left.backend === right.backend && left.threadId === right.threadId
    && (left.ownerInstanceId ?? null) === (right.ownerInstanceId ?? null);
}

/** UI selection keys are distinct from the collision-free JSON keys used by query resources. */
export function navigationThreadSelectionKey(ref: NavigationIdentity): string {
  return ref.ownerInstanceId
    ? federatedThreadIdentityKey({ backend: ref.backend, threadId: ref.threadId, target: { scope: "remote", instanceId: ref.ownerInstanceId } })
    : buildThreadIdentityKey(ref.backend, ref.threadId);
}

/** Resolve a durable selection without consulting whichever rows happen to be loaded. */
export function navigationIdentityFromThreadKey(key: string, target?: FederationTarget): NavigationIdentity | undefined {
  let threadKey = key;
  let ownerInstanceId = target?.scope === "remote" ? target.instanceId : undefined;
  if (key.startsWith("remote:")) {
    const ownerEnd = key.indexOf(":", "remote:".length);
    if (ownerEnd <= "remote:".length) return undefined;
    ownerInstanceId = key.slice("remote:".length, ownerEnd);
    threadKey = key.slice(ownerEnd + 1);
  } else if (key.startsWith("local:")) {
    ownerInstanceId = undefined;
    threadKey = key.slice("local:".length);
  }
  const identity = parseThreadIdentityKey(threadKey);
  return identity && identity.threadId ? { ...identity, ...(ownerInstanceId ? { ownerInstanceId } : {}) } : undefined;
}

/**
 * Canonicalize a selection key against the window's federation target so
 * sidebar selection, selected-detail reads, history, find deep-links, and
 * unread tracking always speak one exact identity key for a selected thread.
 * Non-thread keys (launchpads, pending starts) pass through unchanged.
 */
export function canonicalizeNavigationSelectionKey(
  key: string | undefined,
  target?: FederationTarget,
): string | undefined {
  if (!key) return undefined;
  const identity = navigationIdentityFromThreadKey(key, target);
  if (!identity) return key;
  const canonical = navigationThreadSelectionKey(identity);
  return target?.scope === "remote" && !identity.ownerInstanceId
    ? `local:${canonical}`
    : canonical;
}

export function createNavigationPageState(request: NavigationQueryRequest): NavigationPageState {
  return { request, pendingSequence: 0, acceptedSequence: 0, stale: false };
}

export function beginNavigationPageRead(state: NavigationPageState): NavigationPageState {
  return { ...state, pendingSequence: state.pendingSequence + 1,
    error: isNavigationPeerUnavailable(state.error, state.errorCode) ? state.error : undefined,
    errorCode: isNavigationPeerUnavailable(state.error, state.errorCode) ? state.errorCode : undefined };
}

/** Electron may preserve only the message when a typed peer error crosses IPC. */
export function isNavigationPeerUnavailable(message: string | undefined, code?: Code): boolean {
  if (code !== undefined) return code === Code.ERR_PEER_OFFLINE || code === Code.ERR_PEER_DISCONNECTED;
  return legacyOffline(message);
}

/** Busy replies report admission or a deadline, with no observation of the thread. */
export function navigationReadWasBusy(message: string, code?: Code): boolean {
  if (code !== undefined) return code === Code.ERR_OVERLOADED_BUSY || code === Code.ERR_DEADLINE_EXCEEDED;
  return legacyBusy(message);
}

function mergeEntries(
  previous: readonly NavigationQueryEntry[],
  incoming: readonly NavigationQueryEntry[],
): NavigationQueryEntry[] {
  const byIdentity = new Map(previous.map((entry) => [navigationIdentityKey(entry.row.ref), entry]));
  for (const entry of incoming) byIdentity.set(navigationIdentityKey(entry.row.ref), entry);
  return [...byIdentity.values()];
}

export function navigationLoadedRows(state: NavigationPageState): number {
  const page = state.page;
  return state.ownerRows ?? (page?.modelGroups?.length || page?.directories?.length || page?.entries.length || 0);
}

export function navigationRetainedRange(state: NavigationPageState): NavigationQueryRequest["retainedRange"] {
  const page = state.page;
  if (!page || state.stale) return undefined;
  const count = navigationLoadedRows(state);
  return count ? { revision: page.countsRevision, ownerEpoch: page.ownerEpoch,
    start: page.rangeStart ?? 0, count } : undefined;
}

/** Revision hashes identify content. Only the serving epoch's observation orders it. */
export function navigationPagePredates(page: NavigationQueryPage, previous: NavigationQueryPage): boolean {
  return page.ownerEpoch === previous.ownerEpoch && page.observation !== undefined && previous.observation !== undefined
    && Number.isSafeInteger(page.observation) && Number.isSafeInteger(previous.observation)
    && page.observation < previous.observation;
}

/** Degraded inventory can name current rows but cannot prove which old rows left. */
export function retainUnprovenNavigationRows(previous: NavigationQueryPage | undefined, state: NavigationPageState): NavigationPageState {
  const page = state.page;
  if (!previous || previous.coverage.state === "checking" || page?.coverage.state !== "degraded" || page.queryKey !== previous.queryKey
    || (page.rangeStart ?? 0) !== (previous.rangeStart ?? 0)) return state;
  const entries = mergeEntries(previous.entries, page.entries);
  const directories = new Map(previous.directories?.map((directory) => [directory.key, directory]));
  for (const directory of page.directories ?? []) directories.set(directory.key, directory);
  const selectionDirectory = page.selectionDirectory ?? previous.selectionDirectory;
  if (entries.length === page.entries.length && directories.size === (page.directories?.length ?? 0)
    && selectionDirectory === page.selectionDirectory) return state;
  // This union is presentation data. It cannot acknowledge an owner's exact
  // range, and a later complete observation replaces it outright.
  return { ...state, stale: true, ownerRows: navigationLoadedRows(state), page: { ...page, entries,
    directories: directories.size ? [...directories.values()] : page.directories,
    selectionDirectory,
    metadataDependencies: undefined } };
}

/** A continuation can extend only the precise generation that requested it. */
export function applyNavigationPage(params: {
  state: NavigationPageState;
  sequence: number;
  page: NavigationQueryPage;
  cursor?: string;
}): NavigationPageState {
  const { state, page, sequence, cursor } = params;
  if (sequence !== state.pendingSequence) return state;
  if (page.protocol !== 2) throw Object.assign(new Error("Navigation query protocol 2 is required. Upgrade the owning instance."), { code: Code.ERR_UPGRADE_REQUIRED });
  if (page.complete === Boolean(page.nextCursor)) {
    throw new Error("Navigation page has inconsistent continuation readiness.");
  }
  const previous = state.page;
  if (page.rangeUnchanged) {
    const range = navigationRetainedRange(state);
    if (!previous || !range || cursor || page.unchanged
      || page.queryKey !== previous.queryKey || page.countsRevision !== range.revision
      || page.ownerEpoch !== range.ownerEpoch || page.rangeUnchanged.start !== range.start
      || page.rangeUnchanged.count !== range.count || (page.rangeStart ?? 0) !== range.start
      || page.entries.length || page.directories?.length || page.modelGroups?.length) {
      throw new Error("Navigation range acknowledgment has no matching retained range.");
    }
    return { ...state, acceptedSequence: sequence, stale: false, error: undefined, errorCode: undefined, errorDetail: undefined, rebaselineRequired: false,
      page: { ...page, entries: previous.entries, directories: previous.directories,
        modelGroups: previous.modelGroups, rangeUnchanged: undefined } };
  }
  if (page.unchanged) {
    if (!previous?.complete || state.stale || (previous.rangeStart ?? 0) !== 0 || cursor || page.queryKey !== previous.queryKey
      || page.countsRevision !== previous.countsRevision || page.ownerEpoch !== previous.ownerEpoch) {
      throw new Error("Navigation unchanged response has no complete matching baseline.");
    }
    return { ...state, acceptedSequence: sequence, stale: false, error: undefined, errorCode: undefined, errorDetail: undefined,
      page: navigationPagePredates(previous, page) ? { ...previous, observation: page.observation } : previous };
  }
  if (cursor) {
    if (!previous || previous.nextCursor !== cursor || previous.queryKey !== page.queryKey
      || previous.generation !== page.generation || previous.ownerEpoch !== page.ownerEpoch
      || previous.countsRevision !== page.countsRevision) {
      throw new Error("Navigation continuation does not match its loaded generation.");
    }
    if (page.nextCursor === cursor) throw new Error("Navigation continuation did not advance.");
    const directories = new Map((previous.directories ?? []).map((directory) => [directory.key, directory]));
    for (const directory of page.directories ?? []) directories.set(directory.key, directory);
    const modelGroups = new Map((previous.modelGroups ?? []).map((group) => [JSON.stringify([group.backend, group.model, group.modelMigrationRevision]), group]));
    for (const group of page.modelGroups ?? []) modelGroups.set(JSON.stringify([group.backend, group.model, group.modelMigrationRevision]), group);
    return {
      ...state,
      stale: false,
      error: undefined, errorCode: undefined, errorDetail: undefined,
      page: {
        ...page,
        rangeStart: previous.rangeStart ?? 0,
        entries: mergeEntries(previous.entries, page.entries),
        ...(previous.modelGroups || page.modelGroups ? { modelGroups: [...modelGroups.values()] } : {}),
        ...(previous.directories || page.directories ? { directories: [...directories.values()] } : {}),
      },
    };
  }
  return { ...state, page, ownerRows: undefined, acceptedSequence: sequence, stale: false, error: undefined, errorCode: undefined, errorDetail: undefined,
    rebaselineRequired: false, ancestryWithdrawn: undefined };
}

export function isNavigationCursorExpired(error: unknown): boolean {
  const code = typedNavigationCode(error);
  if (code !== undefined) return code === Code.ERR_CURSOR_EXPIRED;
  return legacyCursor(error);
}

/** Continuation cursor rejected by owner or mismatched against the loaded generation. */
export function isNavigationContinuationInvalid(error: unknown): boolean {
  const code = typedNavigationCode(error);
  if (code !== undefined) return code === Code.ERR_CURSOR_EXPIRED || code === Code.ERR_INVALID_REQUEST;
  return legacyContinuation(error);
}

/** Electron drops the typed code across IPC; the owner prefixes its message with it. */
export function isNavigationAnchorMissing(error: unknown): boolean {
  const code = typedNavigationCode(error);
  if (code !== undefined) return code === Code.ERR_ANCHOR_NOT_FOUND;
  return legacyAnchor(error);
}

function navigationAnchorKey(anchor: NavigationQueryAnchor): string {
  return anchor.kind === "directory" ? JSON.stringify(["directory", anchor.key]) : navigationIdentityKey(anchor.ref);
}

export function navigationAnchorsEqual(left: NavigationQueryAnchor | undefined, right: NavigationQueryAnchor | undefined): boolean {
  return left === right || Boolean(left && right && navigationAnchorKey(left) === navigationAnchorKey(right));
}

/**
 * Where a window resumes after its anchor left the owner's query.
 *
 * An anchor is a position this window saw, not a membership claim: a thread
 * revealed at its anchor can be archived, reparented, pinned or moved before
 * the owner resolves it. A loaded row after the missing one is the nearest
 * survivor (an anchored page starts at its anchor), then one before it. An
 * anchor outside the loaded rows, such as an off-page selection, keeps the
 * window's own first row. A window already at the top restarts there.
 */
export function navigationFallbackAnchor(
  page: NavigationQueryPage | undefined,
  missing: NavigationQueryAnchor,
): NavigationQueryAnchor | undefined {
  if (!page || !(page.rangeStart ?? 0)) return undefined;
  const rows: NavigationQueryAnchor[] = page.directories?.length
    ? page.directories.map((directory) => ({ kind: "directory", key: directory.key }))
    : page.entries.map((entry) => ({ kind: "thread", ref: entry.row.ref }));
  const index = rows.findIndex((row) => navigationAnchorsEqual(row, missing));
  const nearest = index < 0 ? rows[0] : rows[index + 1] ?? rows[index - 1];
  return nearest && !navigationAnchorsEqual(nearest, missing) ? nearest : undefined;
}

export type NavigationPageErrorKind =
  | "page-budget"
  | "item-too-large"
  | "owner-upgrade"
  | "viewer-upgrade"
  | "read-failed";

function errorDetail(error: unknown) {
  return error && typeof error === "object" && "detail_code" in error && typeof error.detail_code === "number"
    ? error.detail_code : undefined;
}

export function navigationPageErrorKind(
  error: string | Error | undefined,
  wireCode = typedNavigationCode(error),
  detail = errorDetail(error),
): NavigationPageErrorKind | undefined {
  if (wireCode !== undefined) {
    if (isNavigationPeerUnavailable(undefined, wireCode)) return undefined;
    if (wireCode === Code.ERR_UPGRADE_REQUIRED) return "owner-upgrade";
    if (wireCode === Code.ERR_ITEM_TOO_LARGE) return "item-too-large";
    if (wireCode === Code.ERR_OVERLOADED_BUSY && detail === retainedPageBudgetDetail) return "page-budget";
    return "read-failed";
  }
  return legacyPageKind(error);
}

const NAVIGATION_PAGE_ERROR_COPY: Record<NavigationPageErrorKind, string> = {
  "page-budget": "Too many thread lists are open. Collapse a directory to load more.",
  "item-too-large": "One thread entry is too large to load.",
  "owner-upgrade": "Update the other instance to see these threads.",
  "viewer-upgrade": "Update PwrAgent to see these threads.",
  "read-failed": "Couldn't load these threads.",
};

export function navigationPageErrorCopy(error: string | Error | undefined): string | undefined {
  const kind = navigationPageErrorKind(error);
  return kind && NAVIGATION_PAGE_ERROR_COPY[kind];
}

export function failNavigationPageRead(
  state: NavigationPageState,
  sequence: number,
  error: unknown,
): NavigationPageState {
  if (sequence !== state.pendingSequence) return state;
  const message = error instanceof Error ? error.message : String(error);
  const errorCode = typedNavigationCode(error);
  const expired = isNavigationCursorExpired(error) || isNavigationAnchorMissing(error);
  const ancestryWithdrawn = state.ancestryWithdrawn
    || (state.request.query.kind === "exact" && state.request.query.ancestryScope === "directory" && !navigationReadWasBusy(message, errorCode));
  return { ...state, stale: Boolean(state.page), error: message, errorCode, errorDetail: errorDetail(error), rebaselineRequired: state.rebaselineRequired || expired,
    ...(ancestryWithdrawn ? { ancestryWithdrawn } : {}) };
}

export function selectNavigationIdentity(
  current: NavigationSelectionState | undefined,
  ref: NavigationIdentity,
): NavigationSelectionState {
  return {
    ref,
    pendingSequence: (current?.pendingSequence ?? 0) + 1,
    readiness: "loading",
    ...(current && navigationIdentityKey(current.ref) === navigationIdentityKey(ref)
      ? { detail: current.detail, stale: current.stale }
      : {}),
  };
}

export function applyNavigationSelectedDetail(params: {
  state: NavigationSelectionState;
  sequence: number;
  detail: NavigationSelectedDetailResponse;
}): NavigationSelectionState {
  const { state, sequence, detail } = params;
  if (sequence !== state.pendingSequence) return state;
  if (detail.protocol !== 2 || navigationIdentityKey(detail.ref) !== navigationIdentityKey(state.ref)) {
    throw new Error("Selected detail does not match the requested owner and thread.");
  }
  if (detail.unchanged) {
    if (state.stale || !state.detail || state.detail.revision !== detail.revision) {
      throw new Error("Selected detail unchanged response has no matching baseline.");
    }
    return { ...state, readiness: state.detail.readiness, error: undefined };
  }
  if (detail.thread && (detail.thread.source !== state.ref.backend || detail.thread.id !== state.ref.threadId)) {
    throw new Error("Selected configuration belongs to another thread.");
  }
  if (detail.readiness === "ready" && detail.identity === "present" && !detail.thread) {
    throw new Error("Selected thread configuration is not ready.");
  }
  if (detail.thread) {
    const owner = detail.thread.federation?.ref.target.scope === "remote" ? detail.thread.federation.ref.target.instanceId : undefined;
    if (detail.thread.federation && (owner !== state.ref.ownerInstanceId
      || detail.thread.federation.ref.backend !== state.ref.backend || detail.thread.federation.ref.threadId !== state.ref.threadId)) {
      throw new Error("Selected configuration belongs to another owner or thread.");
    }
    if (state.ref.ownerInstanceId && !detail.thread.federation) {
      // The response identity is authoritative even if the native owner omitted
      // viewer presentation metadata. Every downstream action must retain it.
      const target = { scope: "remote" as const, instanceId: state.ref.ownerInstanceId };
      const scopedDetail = { ...detail, thread: { ...detail.thread, federation: { instanceLabel: target.instanceId,
        ref: { backend: state.ref.backend, threadId: state.ref.threadId, target } } } };
      return { ...state, detail: scopedDetail, stale: false, readiness: detail.readiness, error: undefined };
    }
  }
  return { ...state, detail, stale: false, readiness: detail.readiness, error: undefined };
}
