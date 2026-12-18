import { useCallback, useEffect, useSyncExternalStore } from "react";
import type {
  ProjectForgeLink,
  ReadProjectForgeLinksResponse,
} from "@pwragent/shared/contracts/project-forge-links";
import { getDesktopApi } from "../../lib/desktop-api";

/**
 * A project card asks main for its forge links when it opens, no more than
 * once per project in this window. Main has its own floor; this one keeps a
 * sweep across project headers from sending an IPC per pass.
 */
export const PROJECT_FORGE_LINKS_REFRESH_MS = 30_000;

type Read = (directoryKey: string) => Promise<ReadProjectForgeLinksResponse> | undefined;

type Entry = { links?: ProjectForgeLink[]; requestedAt: number; pending: boolean };

export type ProjectForgeLinksStore = {
  /** The last answer for a project: undefined until main has answered once. */
  get: (directoryKey: string) => ProjectForgeLink[] | undefined;
  subscribe: (directoryKey: string, listener: () => void) => () => void;
  /** Ask main again unless a request is in flight or was sent recently. */
  refresh: (directoryKey: string) => void;
};

export function sameProjectForgeLinks(
  left: readonly ProjectForgeLink[] | undefined,
  right: readonly ProjectForgeLink[] | undefined,
): boolean {
  if (left === right) return true;
  if (!left || !right || left.length !== right.length) return false;
  return left.every((link, index) => {
    const other = right[index]!;
    return link.provider === other.provider
      && link.host === other.host
      && link.nameWithOwner === other.nameWithOwner
      && link.url === other.url
      && link.role === other.role
      && link.canPush === other.canPush;
  });
}

export function createProjectForgeLinksStore(options: {
  read: Read;
  now?: () => number;
}): ProjectForgeLinksStore {
  const now = options.now ?? Date.now;
  const entries = new Map<string, Entry>();
  const listeners = new Map<string, Set<() => void>>();
  const publish = (directoryKey: string, links: ProjectForgeLink[]): void => {
    const entry = entries.get(directoryKey);
    if (!entry) return;
    // An unchanged answer keeps the same array: the card does not re-render.
    if (sameProjectForgeLinks(entry.links, links)) return;
    entry.links = links;
    for (const listener of listeners.get(directoryKey) ?? []) listener();
  };
  return {
    get: (directoryKey) => entries.get(directoryKey)?.links,
    subscribe: (directoryKey, listener) => {
      let set = listeners.get(directoryKey);
      if (!set) {
        set = new Set();
        listeners.set(directoryKey, set);
      }
      set.add(listener);
      return () => {
        set.delete(listener);
        if (set.size === 0) listeners.delete(directoryKey);
      };
    },
    refresh: (directoryKey) => {
      const entry = entries.get(directoryKey);
      if (entry?.pending) return;
      if (entry && now() - entry.requestedAt < PROJECT_FORGE_LINKS_REFRESH_MS) return;
      // Stamped before the call: the window runs from when the card asked.
      const requestedAt = now();
      const request = options.read(directoryKey);
      if (!request) return;
      const current: Entry = entry ?? { requestedAt: 0, pending: false };
      current.requestedAt = requestedAt;
      current.pending = true;
      entries.set(directoryKey, current);
      void request.then(
        (response) => publish(directoryKey, response.status === "ready" ? response.links : []),
        // A failed read keeps what the card last showed.
        () => undefined,
      ).finally(() => {
        current.pending = false;
      });
    },
  };
}

let defaultStore: ProjectForgeLinksStore | undefined;

function projectForgeLinksStore(): ProjectForgeLinksStore {
  defaultStore ??= createProjectForgeLinksStore({
    read: (directoryKey) => getDesktopApi()?.readProjectForgeLinks?.({ directoryKey }),
  });
  return defaultStore;
}

const noLinks = (): undefined => undefined;
const noSubscription = (): (() => void) => () => undefined;

/**
 * A project's forge links, from the last answer this window has, refreshed
 * when the component mounts (the card opening). `directoryKey` undefined
 * reads nothing.
 */
export function useProjectForgeLinks(
  directoryKey: string | undefined,
  store: ProjectForgeLinksStore = projectForgeLinksStore(),
): ProjectForgeLink[] | undefined {
  const subscribe = useCallback(
    (listener: () => void) => directoryKey ? store.subscribe(directoryKey, listener) : noSubscription(),
    [directoryKey, store],
  );
  const read = useCallback(() => directoryKey ? store.get(directoryKey) : noLinks(), [directoryKey, store]);
  const links = useSyncExternalStore(subscribe, read);
  useEffect(() => {
    if (directoryKey) store.refresh(directoryKey);
  }, [directoryKey, store]);
  return links;
}
