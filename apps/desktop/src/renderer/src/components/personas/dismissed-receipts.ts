import { useCallback, useEffect, useMemo, useState } from "react";

// More than either owner list returns, so a receipt that can still be shown never outlives its dismissal.
const MAX_KEYS = 600;
const CHANGE_EVENT = "pwragent:dismissed-receipts-changed";

/** Says where a dismissed receipt goes, on every control that hides one. */
export const DISMISS_TOOLTIP = "Dismiss from thread view. Doesn’t deny or change settings; stays in Details, under Agent.";

/** Names one displayed result. The subject comes first, so a later result replaces an earlier dismissal. */
export function receiptKey(subject: string, ...shown: (string | number | boolean | null)[]) {
  return JSON.stringify([subject, ...shown]);
}

function subjectOf(key: string): unknown {
  try {
    const parsed: unknown = JSON.parse(key);
    return Array.isArray(parsed) ? parsed[0] : undefined;
  } catch {
    return undefined;
  }
}

function read(storageKey: string): string[] {
  try {
    const parsed: unknown = JSON.parse(window.localStorage.getItem(storageKey) ?? "[]");
    return Array.isArray(parsed) ? parsed.filter((entry): entry is string => typeof entry === "string").slice(-MAX_KEYS) : [];
  } catch {
    return [];
  }
}

/** Dismissal belongs to this viewer. It never reaches the owner or changes the record. */
export function useDismissedReceipts(storageKey: string) {
  const [dismissed, setDismissed] = useState<ReadonlySet<string>>(() => new Set(read(storageKey)));
  useEffect(() => {
    // Every other preference is stored here too, and other windows report each write.
    const sync = (key: string | null) => {
      if (key === storageKey || key === null) setDismissed(new Set(read(storageKey)));
    };
    const onChange = (event: Event) => sync((event as CustomEvent<string>).detail);
    const onStorage = (event: StorageEvent) => sync(event.key);
    window.addEventListener(CHANGE_EVENT, onChange);
    window.addEventListener("storage", onStorage);
    return () => {
      window.removeEventListener(CHANGE_EVENT, onChange);
      window.removeEventListener("storage", onStorage);
    };
  }, [storageKey]);
  const write = useCallback((keys: readonly string[], keep: boolean) => {
    const subjects = new Set(keys.map(subjectOf));
    const update = (entries: Iterable<string>) =>
      [...Array.from(entries).filter((entry) => !subjects.has(subjectOf(entry))), ...(keep ? keys : [])].slice(-MAX_KEYS);
    setDismissed((prev) => new Set(update(prev)));
    try {
      window.localStorage.setItem(storageKey, JSON.stringify(update(read(storageKey))));
      window.dispatchEvent(new CustomEvent<string>(CHANGE_EVENT, { detail: storageKey }));
    } catch {
      // Without storage the receipt stays dismissed until this view remounts.
    }
  }, [storageKey]);
  const dismiss = useCallback((...keys: string[]) => write(keys, true), [write]);
  const restore = useCallback((key: string) => write([key], false), [write]);
  return useMemo(() => ({ dismissed, dismiss, restore }), [dismissed, dismiss, restore]);
}
