import { SqliteFactoryPortfolioStore } from "@pwragent/sqlite-storage/factory-portfolio-store";
import { SqliteFactoryWorktreePoolStore } from "@pwragent/sqlite-storage/factory-worktree-pool-store";
import { SqliteFactoryAutopilotStore } from "@pwragent/sqlite-storage/factory-autopilot-store";
import { SqliteFactoryDeliveryLoopStore } from "@pwragent/sqlite-storage/factory-delivery-loop-store";
import {
  SqliteFactoryDispatchIntentStore,
  SqliteFactoryWorkHolderStore,
  SqliteFactoryDispatchReceiptStore,
} from "@pwragent/sqlite-storage/factory-dispatch-store";
import { SqliteFactoryWorkItemDagStore } from "@pwragent/sqlite-storage/factory-work-item-dag-store";
import { SqliteFactoryStandingStore } from "@pwragent/sqlite-storage/factory-standing-store";
import { SqliteFactoryLandingStore } from "@pwragent/sqlite-storage/factory-landing-store";
import { SqliteFactoryBranchReviewStore } from "@pwragent/sqlite-storage/factory-branch-review-store";
import { SqliteFactoryPrivatePrReviewStore } from "@pwragent/sqlite-storage/factory-private-pr-review-store";
import { SqliteFactoryAdmissionStore } from "@pwragent/sqlite-storage/factory-admission-store";
import { SqliteFactoryLaunchSpendStore } from "@pwragent/sqlite-storage/factory-launch-spend-store";
import { SqliteFactoryPublicationStore } from "@pwragent/sqlite-storage/factory-publication-store";
import { SqliteFactoryReviewCoverageStore } from "@pwragent/sqlite-storage/factory-review-coverage-store";
import { SqliteFactoryQueueSnoozeStore } from "@pwragent/sqlite-storage/factory-queue-snooze-store";
import { SqliteFactoryWorkflowRunStore } from "@pwragent/sqlite-storage/factory-workflow-run-store";
import { SqliteFactoryThreadContinuationStore } from "@pwragent/sqlite-storage/factory-thread-continuation-store";
import { getAppStateDb } from "../state/app-state";
export type { FactoryPublicationRow } from "@pwragent/sqlite-storage/factory-publication-store";

export function createFactoryAdmissionStorage(): SqliteFactoryAdmissionStore {
  return new SqliteFactoryAdmissionStore(getAppStateDb());
}

export function createFactoryLaunchSpendStorage(): SqliteFactoryLaunchSpendStore {
  return new SqliteFactoryLaunchSpendStore(getAppStateDb());
}

export function createFactoryBranchReviewStorage(): SqliteFactoryBranchReviewStore {
  return new SqliteFactoryBranchReviewStore(getAppStateDb());
}

export function createFactoryPrivatePrReviewStorage(): SqliteFactoryPrivatePrReviewStore {
  return new SqliteFactoryPrivatePrReviewStore(getAppStateDb());
}

export function createFactoryPublicationStorage(): SqliteFactoryPublicationStore {
  return new SqliteFactoryPublicationStore(getAppStateDb());
}

export function createFactoryLandingStorage(): SqliteFactoryLandingStore {
  return new SqliteFactoryLandingStore(getAppStateDb());
}

export function createFactoryStandingStorage(): SqliteFactoryStandingStore {
  return new SqliteFactoryStandingStore(getAppStateDb());
}

export function createFactoryAutopilotStorage(): SqliteFactoryAutopilotStore {
  return new SqliteFactoryAutopilotStore(getAppStateDb());
}

export function createFactoryDeliveryLoopStorage(): SqliteFactoryDeliveryLoopStore {
  return new SqliteFactoryDeliveryLoopStore(getAppStateDb());
}

export function createFactoryDispatchReceiptStorage(): SqliteFactoryDispatchReceiptStore {
  return new SqliteFactoryDispatchReceiptStore(getAppStateDb());
}

export function createFactoryDispatchIntentStorage(): SqliteFactoryDispatchIntentStore {
  return new SqliteFactoryDispatchIntentStore(getAppStateDb());
}

export function createFactoryWorkHolderStorage(): SqliteFactoryWorkHolderStore {
  return new SqliteFactoryWorkHolderStore(getAppStateDb());
}

export function createFactoryWorkItemDagStorage(): SqliteFactoryWorkItemDagStore {
  return new SqliteFactoryWorkItemDagStore(getAppStateDb());
}
export type { FactoryStandingGrant, FactoryStandingJob } from "@pwragent/sqlite-storage/factory-standing-store";

export function createFactoryReviewCoverageStorage(): SqliteFactoryReviewCoverageStore {
  return new SqliteFactoryReviewCoverageStore(getAppStateDb());
}
export type { FactoryReviewCoverageVerdictRow } from "@pwragent/sqlite-storage/factory-review-coverage-store";

export function createFactoryQueueSnoozeStorage(): SqliteFactoryQueueSnoozeStore {
  return new SqliteFactoryQueueSnoozeStore(getAppStateDb());
}

const workflowListeners = new Set<() => void>();
export function onFactoryWorkflowRevision(listener: () => void) {
  workflowListeners.add(listener);
  return () => { workflowListeners.delete(listener); };
}

// Deliver after the CAS transaction returns and coalesce synchronous writes.
let revisionPending = false;
function workflowChanged() {
  if (!workflowListeners.size || revisionPending) return;
  revisionPending = true;
  queueMicrotask(() => {
    revisionPending = false;
    for (const listener of workflowListeners) listener();
  });
}

export function createFactoryWorkflowRunStorage(db = getAppStateDb()): SqliteFactoryWorkflowRunStore {
  return new SqliteFactoryWorkflowRunStore(db, workflowChanged);
}

export function createFactoryThreadContinuationStorage(): SqliteFactoryThreadContinuationStore {
  return new SqliteFactoryThreadContinuationStore(getAppStateDb());
}

export function createFactoryWorktreePoolStorage(): SqliteFactoryWorktreePoolStore {
  return new SqliteFactoryWorktreePoolStore(getAppStateDb());
}

export function createFactoryPortfolioStorage(
  addDagNode: ConstructorParameters<typeof SqliteFactoryPortfolioStore>[1],
  db = getAppStateDb(),
) {
  return new SqliteFactoryPortfolioStore(db, addDagNode);
}
