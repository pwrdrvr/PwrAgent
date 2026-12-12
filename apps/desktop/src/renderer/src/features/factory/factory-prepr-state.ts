import type { FactoryLocalItem } from "@pwragent/shared/factory-workflow";

/* -------------------------------------------------------------------------- */
/* Bug 2: Stale-preserving pre-PR read state machine                          */
/* -------------------------------------------------------------------------- */

export interface FactoryPrePrReadState {
  items: FactoryLocalItem[];
  loading: boolean;
  lastSuccessAt?: number;
  readProjectKeys?: ReadonlySet<string>;
  error?: string;
  failedAt?: number;
  requestSeq: number;
}

export const INITIAL_PREPR_READ_STATE: FactoryPrePrReadState = {
  items: [],
  loading: false,
  requestSeq: 0,
};

export type FactoryPrePrReadAction =
  | { type: "start"; seq: number }
  | { type: "succeed"; seq: number; items: FactoryLocalItem[]; now: number; projectKeys?: ReadonlySet<string> }
  | { type: "fail"; seq: number; error: string; now: number }
  | { type: "prune"; activeProjectKeys: ReadonlySet<string> }
  | { type: "reset" };

export function reduceFactoryPrePrReadState(
  state: FactoryPrePrReadState,
  action: FactoryPrePrReadAction,
): FactoryPrePrReadState {
  switch (action.type) {
    case "reset":
      return INITIAL_PREPR_READ_STATE;
    case "prune": {
      const kept = state.items.filter((item) => action.activeProjectKeys.has(item.projectKey));
      const readProjectKeys = state.readProjectKeys && new Set(
        [...state.readProjectKeys].filter((key) => action.activeProjectKeys.has(key)),
      );
      if (kept.length === state.items.length && readProjectKeys?.size === state.readProjectKeys?.size) return state;
      return {
        ...state,
        items: kept,
        readProjectKeys,
      };
    }
    case "start":
      if (action.seq < state.requestSeq) return state;
      return {
        ...state,
        loading: true,
        requestSeq: action.seq,
      };
    case "succeed":
      if (action.seq < state.requestSeq) return state;
      return {
        items: action.items,
        ...(action.projectKeys ? { readProjectKeys: action.projectKeys } : {}),
        loading: false,
        lastSuccessAt: action.now,
        error: undefined,
        failedAt: undefined,
        requestSeq: action.seq,
      };
    case "fail":
      if (action.seq < state.requestSeq) return state;
      return {
        // Stale-while-revalidate: preserve last known good pre-PR rows & age.
        ...state,
        loading: false,
        error: action.error,
        failedAt: action.now,
        requestSeq: action.seq,
      };
  }
}

/* -------------------------------------------------------------------------- */
/* Bug 5: Consistent owning-host wording for pre-PR rows & proof              */
/* -------------------------------------------------------------------------- */

export interface FactoryPrePrHostLabels {
  columnLabel: string;
  railLabel: string;
  emptyCopy: string;
  queueSectionLabel: string;
  pacingLabel: string;
  boardCountSuffix: string;
}

export function resolveFactoryPrePrHostLabels(
  items: readonly Pick<FactoryLocalItem, "peer">[],
  options?: { remoteOnlyHostLabel?: string; isRemoteOnly?: boolean },
): FactoryPrePrHostLabels {
  let hasLocal = false;
  const remoteHosts = new Set<string>();
  for (const item of items) {
    const label = item.peer?.instanceLabel?.trim();
    if (label) {
      remoteHosts.add(label);
    } else if (item.peer?.instanceId) {
      remoteHosts.add(item.peer.instanceId);
    } else {
      hasLocal = true;
    }
  }

  if (!hasLocal && remoteHosts.size === 1) {
    const host = [...remoteHosts][0]!;
    return {
      columnLabel: `${host} · pre-PR`,
      railLabel: host,
      emptyCopy: `No branches in progress on ${host}`,
      queueSectionLabel: `${host} · pre-PR`,
      pacingLabel: "pre-PR",
      boardCountSuffix: `on ${host}`,
    };
  }

  if (remoteHosts.size > 0) {
    return {
      columnLabel: "Pre-PR",
      railLabel: "Pre-PR",
      emptyCopy: "No pre-PR branches in progress",
      queueSectionLabel: "Pre-PR",
      pacingLabel: "pre-PR",
      boardCountSuffix: "pre-PR",
    };
  }

  if (items.length === 0 && options?.remoteOnlyHostLabel) {
    const host = options.remoteOnlyHostLabel.trim();
    return {
      columnLabel: `${host} · pre-PR`,
      railLabel: host,
      emptyCopy: `No branches in progress on ${host}`,
      queueSectionLabel: `${host} · pre-PR`,
      pacingLabel: "pre-PR",
      boardCountSuffix: `on ${host}`,
    };
  }

  if (items.length === 0 && options?.isRemoteOnly) {
    return {
      columnLabel: "Pre-PR",
      railLabel: "Pre-PR",
      emptyCopy: "No pre-PR branches in progress",
      queueSectionLabel: "Pre-PR",
      pacingLabel: "pre-PR",
      boardCountSuffix: "pre-PR",
    };
  }

  return {
    columnLabel: "Local · pre-PR",
    railLabel: "Local",
    emptyCopy: "No local branches in progress",
    queueSectionLabel: "Pre-PR · local",
    pacingLabel: "local",
    boardCountSuffix: "local",
  };
}

export interface FactoryLocalDrawerOwnerCopy {
  proofAriaLabel: string;
  reviewTileTitle: string;
  reviewNotRunSub: string;
  blastRadiusSub: string;
  commitLabel: string;
  commitButton: string;
  tabsAriaLabel: string;
  overviewHeading: string;
}

export function resolveFactoryPrePrItemHostLabel(
  item: Pick<FactoryLocalItem, "peer"> | undefined,
): string | undefined {
  const label = item?.peer?.instanceLabel?.trim();
  if (label) return label;
  const id = item?.peer?.instanceId?.trim();
  return id || undefined;
}

export function formatFactoryPrePrThreadCount(
  localCount: number,
  labels: Pick<FactoryPrePrHostLabels, "boardCountSuffix">,
): string {
  const noun = localCount === 1 ? "thread" : "threads";
  if (labels.boardCountSuffix === "local") {
    return `${localCount} local ${noun}`;
  }
  const suffix = labels.boardCountSuffix.startsWith("on ")
    ? ` ${labels.boardCountSuffix}`
    : "";
  return `${localCount} pre-PR ${noun}${suffix}`;
}

export function resolveFactoryLocalDrawerOwnerCopy(
  item: Pick<FactoryLocalItem, "peer" | "baseBranch">,
): FactoryLocalDrawerOwnerCopy {
  const host = resolveFactoryPrePrItemHostLabel(item);
  if (!host) {
    return {
      proofAriaLabel: "Local branch evidence",
      reviewTileTitle: "Local review",
      reviewNotRunSub: `Local diff vs ${item.baseBranch}`,
      blastRadiusSub: "Local branch · not pushed",
      commitLabel: "Local commit message (never pushes)",
      commitButton: "Commit locally",
      tabsAriaLabel: "Local thread details",
      overviewHeading: "Local branch status",
    };
  }
  return {
    proofAriaLabel: `${host} branch evidence`,
    reviewTileTitle: `${host} review`,
    reviewNotRunSub: `${host} diff vs ${item.baseBranch}`,
    blastRadiusSub: `${host} branch · not pushed`,
    commitLabel: `Commit message on ${host} (never pushes)`,
    commitButton: `Commit on ${host}`,
    tabsAriaLabel: `${host} thread details`,
    overviewHeading: `${host} branch status`,
  };
}

/* -------------------------------------------------------------------------- */
/* Bug 6: Durable accepted-action receipt & selection retention               */
/* -------------------------------------------------------------------------- */

export interface FactoryAcceptedActionReceipt {
  id: string;
  kind: "open_pr" | "start_next_chunk";
  projectKey: string;
  projectLabel: string;
  sourceItemId: string;
  sourceRowKey: string;
  sourceTitle: string;
  branch?: string;
  threadRef: string;
  hostLabel?: string;
  acceptedAt: number;
  prNumber?: number;
  prUrl?: string;
  mergedPrNumber?: number;
  waveCount?: number;
  turnId?: string;
}

const PR_URL_NUMBER_RE = /\/(?:pull|merge_requests)\/(\d+)(?:[/?#]|$)/i;

export function parsePrNumberFromUrl(url: string | undefined): number | undefined {
  if (!url) return undefined;
  const match = PR_URL_NUMBER_RE.exec(url.trim());
  if (!match) return undefined;
  const num = Number.parseInt(match[1]!, 10);
  return Number.isSafeInteger(num) && num > 0 ? num : undefined;
}

export function buildOpenPrActionReceipt(params: {
  localItem: FactoryLocalItem;
  prNumber?: number;
  prUrl?: string;
  now?: number;
}): FactoryAcceptedActionReceipt {
  const { localItem, prUrl } = params;
  const prNumber = params.prNumber ?? parsePrNumberFromUrl(prUrl);
  const now = params.now ?? Date.now();
  return {
    id: `open_pr:${localItem.projectKey}:${localItem.key}:${now}`,
    kind: "open_pr",
    projectKey: localItem.projectKey,
    projectLabel: localItem.projectLabel,
    sourceItemId: `${localItem.projectKey}::${localItem.key}`,
    sourceRowKey: localItem.key,
    sourceTitle: localItem.title,
    ...(localItem.branch ? { branch: localItem.branch } : {}),
    threadRef: localItem.threadRef,
    ...(localItem.peer?.instanceLabel ? { hostLabel: localItem.peer.instanceLabel } : {}),
    acceptedAt: now,
    ...(prNumber !== undefined ? { prNumber } : {}),
    ...(prUrl ? { prUrl } : {}),
  };
}

export function buildNextChunkActionReceipt(params: {
  localItem: FactoryLocalItem;
  mergedPrNumber?: number;
  waveCount?: number;
  turnId?: string;
  now?: number;
}): FactoryAcceptedActionReceipt {
  const { localItem } = params;
  const now = params.now ?? Date.now();
  return {
    id: `next_chunk:${localItem.projectKey}:${localItem.key}:${now}`,
    kind: "start_next_chunk",
    projectKey: localItem.projectKey,
    projectLabel: localItem.projectLabel,
    sourceItemId: `${localItem.projectKey}::${localItem.key}`,
    sourceRowKey: localItem.key,
    sourceTitle: localItem.title,
    ...(localItem.branch ? { branch: localItem.branch } : {}),
    threadRef: localItem.threadRef,
    ...(localItem.peer?.instanceLabel ? { hostLabel: localItem.peer.instanceLabel } : {}),
    acceptedAt: now,
    ...(params.mergedPrNumber !== undefined ? { mergedPrNumber: params.mergedPrNumber } : {}),
    ...(params.waveCount !== undefined ? { waveCount: params.waveCount } : {}),
    ...(params.turnId ? { turnId: params.turnId } : {}),
  };
}

export function receiptMatchesBoardSelection(
  receipt: Pick<FactoryAcceptedActionReceipt, "sourceItemId" | "sourceRowKey">,
  boardSelectedRowKey: string | undefined,
): boolean {
  if (!boardSelectedRowKey) return false;
  return boardSelectedRowKey === receipt.sourceItemId || boardSelectedRowKey === receipt.sourceRowKey;
}

export function shouldReceiptHoldQueueDrawer(params: {
  receipt: FactoryAcceptedActionReceipt | undefined;
  resolution: FactoryAcceptedActionResolution | undefined;
  scopedProjectKeys: ReadonlySet<string>;
  selectedQueueId: string | undefined;
  hasSelectedInRail: boolean;
}): boolean {
  const { receipt, resolution, scopedProjectKeys, selectedQueueId, hasSelectedInRail } = params;
  if (!receipt || !resolution) return false;
  if (!scopedProjectKeys.has(receipt.projectKey)) return false;
  if (resolution.status === "materialized_in_rail") return false;
  return (
    selectedQueueId === undefined
    || selectedQueueId === receipt.sourceItemId
    || !hasSelectedInRail
  );
}

export function shouldReceiptHoldBoardDrawer(params: {
  receipt: FactoryAcceptedActionReceipt | undefined;
  scopedProjectKeys: ReadonlySet<string>;
  boardSelectedRowKey: string | undefined;
}): boolean {
  const { receipt, scopedProjectKeys, boardSelectedRowKey } = params;
  if (!receipt) return false;
  if (!scopedProjectKeys.has(receipt.projectKey)) return false;
  return receiptMatchesBoardSelection(receipt, boardSelectedRowKey);
}

export interface FactoryReceiptMatchCandidate {
  id: string;
  projectKey: string;
  section: "ready" | "needs_you" | "pre_pr" | "background";
  prNumber?: number;
  prUrl?: string;
  localThreadRef?: string;
  localHasPendingContinuation?: boolean;
  localAgentRunning?: boolean;
}

export type FactoryAcceptedActionResolution =
  | { status: "materialized_in_rail"; targetItemId: string }
  | { status: "materialized_in_board"; targetItemId: string }
  | { status: "pending" };

export function resolveAcceptedActionReceipt(
  receipt: FactoryAcceptedActionReceipt,
  allCandidates: readonly FactoryReceiptMatchCandidate[],
  railItemIds: ReadonlySet<string>,
): FactoryAcceptedActionResolution {
  if (receipt.kind === "open_pr") {
    const normalizedUrl = receipt.prUrl?.trim().replace(/\/+$/, "").toLowerCase();
    const match = allCandidates.find((candidate) => {
      if (candidate.projectKey !== receipt.projectKey) return false;
      if (receipt.prNumber !== undefined && candidate.prNumber === receipt.prNumber) return true;
      if (normalizedUrl && candidate.prUrl?.trim().replace(/\/+$/, "").toLowerCase() === normalizedUrl) return true;
      return false;
    });
    if (!match) return { status: "pending" };
    return railItemIds.has(match.id)
      ? { status: "materialized_in_rail", targetItemId: match.id }
      : { status: "materialized_in_board", targetItemId: match.id };
  }

  // For `start_next_chunk`, consider materialized once the thread appears as a refreshed
  // active/working pre-PR item (no longer showing the old pending continuation prompt).
  const match = allCandidates.find((candidate) => (
    candidate.projectKey === receipt.projectKey
    && candidate.localThreadRef === receipt.threadRef
    && (!candidate.localHasPendingContinuation || candidate.localAgentRunning)
  ));
  if (!match) return { status: "pending" };
  return railItemIds.has(match.id)
    ? { status: "materialized_in_rail", targetItemId: match.id }
    : { status: "materialized_in_board", targetItemId: match.id };
}
