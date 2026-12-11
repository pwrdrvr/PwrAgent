/**
 * Zero-SQLite window/profile state helpers for Factory guided setup markers
 * (step 3 plan review mark, setup dismissal mark, workflow save mark) and
 * session-scoped action receipts & attempt history.
 */

import {
  capFactoryAttemptsMap,
  FACTORY_ACTION_RECEIPTS_MAX,
  type FactoryActionReceipt,
  type FactoryItemAttempt,
} from "@pwragent/shared/factory-guided-setup";

const SETUP_STATE_KEY = "pwragent.factory.guidedSetupState.v1";
const RECEIPTS_SESSION_KEY = "pwragent.factory.actionReceipts.v1";
const ATTEMPTS_STORAGE_KEY = "pwragent.factory.itemAttempts.v1";

export interface FactoryProjectSetupLocalState {
  planReviewedAt?: number;
  planReviewedRevision?: string;
  workflowSavedAt?: number;
  dismissedAt?: number;
  lastDoneCount?: number;
}

type SetupStateMap = Record<string, FactoryProjectSetupLocalState>;

export function readFactorySetupLocalState(): SetupStateMap {
  if (typeof window === "undefined") return {};
  try {
    const raw = window.localStorage.getItem(SETUP_STATE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    return parsed as SetupStateMap;
  } catch {
    return {};
  }
}

export function writeFactorySetupLocalState(
  projectKey: string,
  patch: Partial<FactoryProjectSetupLocalState>,
): SetupStateMap {
  const current = readFactorySetupLocalState();
  const prev = current[projectKey] ?? {};
  const merged: FactoryProjectSetupLocalState = { ...prev, ...patch };
  // Allow explicit `undefined` to clear a field (e.g. clearing dismissedAt on regression).
  if ("dismissedAt" in patch && patch.dismissedAt === undefined) {
    delete merged.dismissedAt;
  }
  const next: SetupStateMap = { ...current, [projectKey]: merged };
  if (typeof window !== "undefined") {
    try {
      window.localStorage.setItem(SETUP_STATE_KEY, JSON.stringify(next));
    } catch {
      // Disposable UI state; falls back to empty.
    }
  }
  return next;
}

export function readSessionActionReceipts(): FactoryActionReceipt[] {
  if (typeof window === "undefined") return [];
  try {
    const raw = window.sessionStorage.getItem(RECEIPTS_SESSION_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? (parsed as FactoryActionReceipt[]) : [];
  } catch {
    return [];
  }
}

export function writeSessionActionReceipts(receipts: readonly FactoryActionReceipt[]): void {
  if (typeof window === "undefined") return;
  try {
    window.sessionStorage.setItem(
      RECEIPTS_SESSION_KEY,
      JSON.stringify(receipts.slice(0, FACTORY_ACTION_RECEIPTS_MAX)),
    );
  } catch {
    // Disposable session state.
  }
}

export type FactoryAttemptsByItemMap = Record<string, FactoryItemAttempt[]>;

export function readFactoryItemAttempts(): FactoryAttemptsByItemMap {
  if (typeof window === "undefined") return {};
  try {
    const raw = window.localStorage.getItem(ATTEMPTS_STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    return parsed as FactoryAttemptsByItemMap;
  } catch {
    return {};
  }
}

export function writeFactoryItemAttempts(map: FactoryAttemptsByItemMap): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(ATTEMPTS_STORAGE_KEY, JSON.stringify(capFactoryAttemptsMap(map)));
  } catch {
    // Disposable local history cache.
  }
}
