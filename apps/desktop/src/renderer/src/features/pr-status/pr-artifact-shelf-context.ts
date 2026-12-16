import {
  pullRequestArtifactKey,
  pullRequestArtifactPrKey,
  type ParsedPullRequestArtifactLink,
} from "@pwragent/shared/contracts/pull-request-artifacts";
import { createContext, useContext, useLayoutEffect, useSyncExternalStore } from "react";

export type RegisteredArtifactMention = {
  key: string;
  prKey: string;
  link: ParsedPullRequestArtifactLink;
  authoredLabel?: string;
};

type MentionEntry = {
  id: number;
  mention: RegisteredArtifactMention;
};

/**
 * Per-message coordination store between inline `PrArtifactLinkChip` instances
 * and the message's bottom `ArtifactPreviewShelf`.
 *
 * 1. Tracks rendered artifact links in first-mention order (across split
 *    message segments) without re-parsing Markdown.
 * 2. Toggles `.is-linked` directly on registered chip and shelf-card DOM nodes
 *    on hover, so pointer emphasis never re-renders the message's Markdown.
 */
export type ArtifactShelfStore = {
  registerMention: (link: ParsedPullRequestArtifactLink, authoredLabel?: string) => () => void;
  registerElement: (key: string, element: HTMLElement) => () => void;
  setLinked: (key: string, source: object, active: boolean) => void;
  subscribe: (listener: () => void) => () => void;
  getVersion: () => number;
  getMentions: () => readonly RegisteredArtifactMention[];
};

export function createArtifactShelfStore(): ArtifactShelfStore {
  let nextId = 1;
  const entries: MentionEntry[] = [];
  const listeners = new Set<() => void>();
  const elementsByKey = new Map<string, Set<HTMLElement>>();
  const activeSourcesByKey = new Map<string, Set<object>>();
  let version = 0;
  let cachedMentions: { version: number; items: readonly RegisteredArtifactMention[] } | undefined;

  const notify = () => {
    version += 1;
    for (const listener of listeners) {
      listener();
    }
  };

  const syncLinkedClass = (key: string) => {
    const active = (activeSourcesByKey.get(key)?.size ?? 0) > 0;
    const elements = elementsByKey.get(key);
    if (!elements) return;
    for (const el of elements) {
      el.classList.toggle("is-linked", active);
    }
  };

  return {
    registerMention(link, authoredLabel) {
      const key = pullRequestArtifactKey(link);
      const prKey = pullRequestArtifactPrKey(link.pr)
        ?? `${link.pr.provider.toLowerCase()}/${link.pr.org.toLowerCase()}/${link.pr.repo.toLowerCase()}#${link.pr.number}`;
      const id = nextId++;
      entries.push({
        id,
        mention: {
          key,
          prKey,
          link,
          ...(authoredLabel ? { authoredLabel } : {}),
        },
      });
      notify();
      let active = true;
      return () => {
        if (!active) return;
        active = false;
        const index = entries.findIndex((candidate) => candidate.id === id);
        if (index >= 0) {
          entries.splice(index, 1);
          notify();
        }
      };
    },

    registerElement(key, element) {
      let set = elementsByKey.get(key);
      if (!set) {
        set = new Set();
        elementsByKey.set(key, set);
      }
      set.add(element);
      if ((activeSourcesByKey.get(key)?.size ?? 0) > 0) {
        element.classList.add("is-linked");
      }
      return () => {
        element.classList.remove("is-linked");
        const current = elementsByKey.get(key);
        if (!current) return;
        current.delete(element);
        if (current.size === 0) {
          elementsByKey.delete(key);
        }
      };
    },

    setLinked(key, source, active) {
      let sources = activeSourcesByKey.get(key);
      if (active) {
        if (!sources) {
          sources = new Set();
          activeSourcesByKey.set(key, sources);
        }
        sources.add(source);
      } else if (sources) {
        sources.delete(source);
        if (sources.size === 0) {
          activeSourcesByKey.delete(key);
        }
      }
      syncLinkedClass(key);
    },

    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },

    getVersion() {
      return version;
    },

    getMentions() {
      if (cachedMentions?.version === version) {
        return cachedMentions.items;
      }
      const seen = new Set<string>();
      const unique: RegisteredArtifactMention[] = [];
      for (const entry of entries) {
        if (seen.has(entry.mention.key)) continue;
        seen.add(entry.mention.key);
        unique.push(entry.mention);
      }
      cachedMentions = { version, items: unique };
      return unique;
    },
  };
}

export const ArtifactShelfStoreContext = createContext<ArtifactShelfStore | undefined>(undefined);

export function useArtifactShelfStore(): ArtifactShelfStore | undefined {
  return useContext(ArtifactShelfStoreContext);
}

export function useArtifactShelfMentions(
  store: ArtifactShelfStore | undefined,
): readonly RegisteredArtifactMention[] {
  const subscribe = store?.subscribe ?? emptySubscribe;
  const getVersion = store?.getVersion ?? zeroVersion;
  useSyncExternalStore(subscribe, getVersion, zeroVersion);
  return store ? store.getMentions() : EMPTY_MENTIONS;
}

export function useRegisterArtifactMention(
  link: ParsedPullRequestArtifactLink,
  authoredLabel: string | undefined,
): void {
  const store = useArtifactShelfStore();
  useLayoutEffect(() => {
    if (!store) return;
    return store.registerMention(link, authoredLabel);
  }, [authoredLabel, link, store]);
}

const EMPTY_MENTIONS: readonly RegisteredArtifactMention[] = [];
function emptySubscribe(): () => void {
  return () => {};
}
function zeroVersion(): number {
  return 0;
}
