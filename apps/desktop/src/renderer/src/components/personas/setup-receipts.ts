import type { SetupProposal } from "@pwragent/shared/setup-proposal";
import { useCallback, useEffect, useState } from "react";

const STORAGE_KEY = "pwragent.setup.dismissedReceipts";
const MAX_KEYS = 200;
const CHANGE_EVENT = "pwragent:setup-receipts-changed";

/** Completed results may collapse and be dismissed. Everything else still needs the operator. */
export function setupSettled({ status, closedAt }: Pick<SetupProposal, "status" | "closedAt">) {
  return status === "denied" || status === "applied" || status === "expired"
    || status === "partial" && closedAt !== undefined;
}

/**
 * Names one displayed result. A new version, another closure or a warning that
 * arrives later is a different receipt, so an earlier dismissal cannot hide it.
 */
export function setupReceiptKey(p: SetupProposal) {
  return JSON.stringify([p.id, p.version, p.status, p.closedAt ?? null,
    Boolean(p.deliveryFailed), Boolean(p.deliveryUncertain), Boolean(p.bootstrapUncertain)]);
}

function read(): string[] {
  try {
    const parsed: unknown = JSON.parse(window.localStorage.getItem(STORAGE_KEY) ?? "[]");
    return Array.isArray(parsed) ? parsed.filter((entry): entry is string => typeof entry === "string").slice(-MAX_KEYS) : [];
  } catch {
    return [];
  }
}

/** Dismissal belongs to this viewer. It never reaches the owner or changes the proposal. */
export function useDismissedSetupReceipts() {
  const [dismissed, setDismissed] = useState<ReadonlySet<string>>(() => new Set(read()));
  useEffect(() => {
    const sync = () => setDismissed(new Set(read()));
    window.addEventListener(CHANGE_EVENT, sync);
    window.addEventListener("storage", sync);
    return () => {
      window.removeEventListener(CHANGE_EVENT, sync);
      window.removeEventListener("storage", sync);
    };
  }, []);
  const dismiss = useCallback((key: string) => {
    const next = [...read().filter((entry) => entry !== key), key].slice(-MAX_KEYS);
    setDismissed((prev) => new Set(prev).add(key));
    try {
      window.localStorage.setItem(STORAGE_KEY, JSON.stringify(next));
      window.dispatchEvent(new CustomEvent(CHANGE_EVENT));
    } catch {
      // Without storage the receipt stays dismissed until this view remounts.
    }
  }, []);
  return { dismissed, dismiss };
}
