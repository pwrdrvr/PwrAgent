import {
  forgeReferenceKey,
  type ForgeReferenceResolution,
  type ParsedForgeReference,
  type TranscriptForgeReferenceStatuses,
} from "@pwragent/shared/contracts/forge-references";
import { useCallback, useMemo, useSyncExternalStore } from "react";
import { type DesktopApi, useDesktopApi } from "./desktop-api";

/**
 * One publisher per renderer for issue and stack chips, shared by every
 * transcript. Like `TranscriptPrStatusStore`, it reports each distinct number
 * once with whether any chip shows it, and batches changes for 50ms, so a
 * transcript with thousands of chips sends one small update per scroll.
 */
export class TranscriptForgeReferenceStore {
  private readonly entries = new Map<string, {
    url: string;
    subscribers: Map<() => void, boolean>;
    visibleCount: number;
    reference?: ForgeReferenceResolution;
    fetchedAt: number;
  }>();
  private readonly dirtyKeys = new Set<string>();
  private subscriberCount = 0;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private unsubscribe: (() => void) | undefined;

  constructor(private readonly api: DesktopApi) {}

  getSnapshot(key: string): ForgeReferenceResolution | undefined {
    return this.entries.get(key)?.reference;
  }

  subscribe(key: string, url: string, visible: boolean, listener: () => void): () => void {
    let entry = this.entries.get(key);
    if (!entry) {
      entry = { url, subscribers: new Map(), visibleCount: 0, fetchedAt: 0 };
      this.entries.set(key, entry);
    }
    const wasVisible = entry.visibleCount > 0;
    const wasEmpty = entry.subscribers.size === 0;
    entry.subscribers.set(listener, visible);
    if (visible) entry.visibleCount += 1;
    this.subscriberCount += 1;
    this.unsubscribe ??= this.api.onTranscriptForgeReferenceStatuses?.((statuses) => this.receive(statuses));
    if (wasEmpty || wasVisible !== (entry.visibleCount > 0)) this.schedulePublish(key);
    return () => {
      const previouslyVisible = entry.visibleCount > 0;
      if (entry.subscribers.get(listener)) entry.visibleCount -= 1;
      entry.subscribers.delete(listener);
      this.subscriberCount -= 1;
      if (!entry.subscribers.size || previouslyVisible !== (entry.visibleCount > 0)) this.schedulePublish(key);
    };
  }

  private receive({ statuses }: TranscriptForgeReferenceStatuses): void {
    for (const { key, reference, fetchedAt } of statuses) {
      const entry = this.entries.get(key);
      if (!entry || entry.fetchedAt >= fetchedAt) continue;
      entry.reference = reference;
      entry.fetchedAt = fetchedAt;
      for (const listener of entry.subscribers.keys()) listener();
    }
  }

  private schedulePublish(key: string): void {
    this.dirtyKeys.add(key);
    if (this.timer) return;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      const updates: { url: string; visible: boolean }[] = [];
      const removedUrls: string[] = [];
      for (const dirtyKey of this.dirtyKeys) {
        const entry = this.entries.get(dirtyKey);
        if (!entry) continue;
        if (!entry.subscribers.size) {
          removedUrls.push(entry.url);
          this.entries.delete(dirtyKey);
        } else {
          updates.push({ url: entry.url, visible: entry.visibleCount > 0 });
        }
      }
      this.dirtyKeys.clear();
      void this.api.setTranscriptForgeReferences?.({ updates, removedUrls })
        .then((statuses) => this.receive(statuses))
        .catch(() => {
          // A failed request keeps the last answer; main owns retries.
        });
      if (!this.subscriberCount) {
        this.unsubscribe?.();
        this.unsubscribe = undefined;
      }
    }, 50);
  }
}

const stores = new WeakMap<DesktopApi, TranscriptForgeReferenceStore>();

/**
 * The live answer for an issue or stack link, once the chip has been on
 * screen. Undefined until main answers; null when this window has no bridge
 * and nothing will answer.
 */
export function useTranscriptForgeReference(
  reference: ParsedForgeReference,
  interest: { seen: boolean; visible: boolean },
): ForgeReferenceResolution | undefined | null {
  const api = useDesktopApi();
  const store = useMemo(() => {
    if (!api?.setTranscriptForgeReferences || !api.onTranscriptForgeReferenceStatuses) return undefined;
    let existing = stores.get(api);
    if (!existing) {
      existing = new TranscriptForgeReferenceStore(api);
      stores.set(api, existing);
    }
    return existing;
  }, [api]);
  const key = forgeReferenceKey(reference);
  const { url } = reference;
  const subscribe = useCallback((listener: () => void) => {
    if (!interest.seen || !store) return () => {};
    return store.subscribe(key, url, interest.visible, listener);
  }, [key, url, interest.seen, interest.visible, store]);
  const getSnapshot = useCallback(() => store?.getSnapshot(key), [key, store]);
  const resolution = useSyncExternalStore(subscribe, getSnapshot, () => undefined);
  return store ? resolution : null;
}
