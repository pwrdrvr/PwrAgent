import type { AppServerBackendKind } from "./contracts/normalized-app-server";

/**
 * Keyed dispatch between a Factory coordinator and the machine that runs the work.
 *
 * The coordinator records an intent before it asks. The owner records a receipt
 * before it starts anything. A lost reply is settled by asking about the same
 * key, never by sending the work again.
 */
export interface FactoryPeerDispatchStartRequest {
  operation: "start";
  /** Chosen by the coordinator, once per dispatch. */
  dispatchKey: string;
  repositoryKey: string;
  /** Identifies the tracker item across coordinators, so a handover cannot start it twice. */
  workItemKey: string;
  /** The planned step, so a repeat of one step differs from the next step in the same thread. */
  action: string;
  refineryEpoch: number;
  backend: AppServerBackendKind;
  workMode: "worktree" | "local";
  branchName?: string;
  prompt: string;
  /** Continues a thread this owner already has instead of creating one. */
  existingThread?: { backend: AppServerBackendKind; threadId: string };
  /** The item may run only in that thread, because the thread was adopted. */
  requireExistingThread?: boolean;
  /** The owner must refuse unless it is a contained Outpost. */
  requiresContainment?: boolean;
  /** An operator chose to ignore battery, metered-network and departure limits. */
  ignoreSoftAvailability?: boolean;
}

export interface FactoryPeerDispatchSettleRequest {
  operation: "settle";
  dispatchKey: string;
}

export type FactoryPeerDispatchRequest =
  | FactoryPeerDispatchStartRequest
  | FactoryPeerDispatchSettleRequest;

export const FACTORY_DISPATCH_REFUSALS = [
  "not_coordinator",
  "not_enrolled",
  "not_accepting_work",
  "no_checkout",
  "isolation_unavailable",
  "key_retired",
  "start_failed",
] as const;
export type FactoryDispatchRefusal = (typeof FACTORY_DISPATCH_REFUSALS)[number];

export type FactoryPeerDispatchResponse =
  | {
    status: "started";
    backend: AppServerBackendKind;
    threadId: string;
    worktreePath?: string;
    /** The owner already had this item, under this key or an earlier coordinator's. */
    alreadyStarted?: boolean;
  }
  | { status: "in_progress" }
  /** The key can never start work from now on. */
  | { status: "not_started" }
  | { status: "refused"; reason: FactoryDispatchRefusal; detail: string };

export const MAX_FACTORY_DISPATCH_PROMPT_CHARS = 400_000;

/** What the owner remembers about one dispatch key. It never holds the prompt. */
export interface FactoryDispatchReceipt {
  coordinatorId: string;
  dispatchKey: string;
  /** Empty when the key was retired before the owner ever saw a start for it. */
  repositoryKey: string;
  workItemKey: string;
  action?: string;
  refineryEpoch: number;
  /**
   * `reserved`: starting, no thread yet. `thread`: the thread exists and its turn
   * may have started. `retired`: this key will never start work.
   */
  state: "reserved" | "thread" | "retired";
  backend?: AppServerBackendKind;
  threadId?: string;
  worktreePath?: string;
  updatedAt: number;
}

/** What the coordinator remembers about the newest remote dispatch of one item. */
export interface FactoryDispatchIntent {
  projectKey: string;
  issueId: string;
  dispatchKey: string;
  action: string;
  workMode: "worktree" | "local";
  hostInstanceId: string;
  hostLabel?: string;
  machineId?: string;
  ownerProjectKey?: string;
  refineryEpoch: number;
  /** False when the host's version cannot answer about a key. */
  settleable: boolean;
  createdAt: number;
}

/** The same tracker item has this key on every coordinator. */
export function factoryDispatchItemKey(issue: { id: string; source?: string }): string {
  return `${issue.source ?? "linear"}:${issue.id}`;
}

/** Which machine holds one tracker item. Every machine of a shared project keeps a copy. */
export interface FactoryWorkHolder {
  repositoryKey: string;
  workItemKey: string;
  /** Absent once it is proven that the item never started there. */
  holderInstanceId?: string;
  holderLabel?: string;
  /** The coordinator that placed the item. */
  coordinatorId: string;
  refineryEpoch: number;
  updatedAt: number;
}

export const MAX_FACTORY_WORK_HOLDERS = 500;

/** Positive when `left` replaces `right`. Total, so every machine keeps the same entry. */
export function compareFactoryWorkHolders(left: FactoryWorkHolder, right: FactoryWorkHolder): number {
  return left.refineryEpoch - right.refineryEpoch
    || left.updatedAt - right.updatedAt
    || compareText(left.coordinatorId, right.coordinatorId)
    || compareText(left.holderInstanceId ?? "", right.holderInstanceId ?? "");
}

function compareText(left: string, right: string): number {
  return left === right ? 0 : left < right ? -1 : 1;
}
