import { buildThreadIdentityKey, parseThreadIdentityKey, type NavigationThreadSummary } from "@pwragent/shared/contracts/navigation";
import { federatedThreadIdentityKey, type FederationInstanceId } from "@pwragent/shared/contracts/federation";
import { isThreadLinkId, parseThreadUrl, type ThreadLinkRef } from "@pwragent/shared/contracts/thread-link";
import {
  type AppServerBackendKind,
  type AppServerThreadTitleSource,
  type LinkedDirectorySummary,
} from "@pwragent/shared/contracts/normalized-app-server";
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useSyncExternalStore,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
} from "react";
import { getDesktopApi } from "./desktop-api";
import { readRendererFederationTarget } from "./federation-window";
import { isPendingEntryId } from "./pending-entry-id";
import { observeThreadLinkRows, observeThreadTitle, readThreadLinkRow, threadTitleGeneration, type ThreadLinkRow } from "./thread-link-rows";

export type ResolvedThreadLink = {
  backend: AppServerBackendKind;
  inThreadList?: boolean;
  instanceId?: FederationInstanceId;
  instanceLabel?: string;
  messageId?: string;
  threadId: string;
  title: string;
  /** This exact title came from an owner-backed snapshot, rather than a fallback label. */
  titleOrigin?: "owner";
  /** Orders a one-time title capture against subsequent navigation and owner reads. */
  titleCaptureGeneration?: number;
  titleSource?: AppServerThreadTitleSource;
  gitBranch?: string;
  linkedDirectories?: LinkedDirectorySummary[];
};

export type ThreadLinkSource = {
  instanceLabel?: string;
  backend: AppServerBackendKind;
  instanceId: FederationInstanceId;
  /** Pending text uses its author's instance for URLs the bridge will stamp. */
  authoredHere?: { instanceId?: FederationInstanceId };
};

/**
 * The frame a pending entry's links are read in. A pending entry is text the
 * operator wrote here and the owner has not recorded yet. Its bare links name
 * this machine's threads, as the federation bridge reads them when it sends
 * the text; the owner's copy names this machine explicitly. Without a known
 * machine id they stay bare, which the main window reads as this machine too.
 */
export function pendingEntryLinkSource(
  source: ThreadLinkSource | undefined,
  localInstanceId: FederationInstanceId | undefined,
): ThreadLinkSource | undefined {
  return source ? { ...source, authoredHere: { instanceId: localInstanceId } } : undefined;
}

/** The frame one transcript entry's links are read in. */
export function transcriptEntryLinkSource(
  entryId: string,
  source: ThreadLinkSource | undefined,
  pendingSource: ThreadLinkSource | undefined,
): ThreadLinkSource | undefined {
  return isPendingEntryId(entryId) ? pendingSource : source;
}

/**
 * Whether a link names this machine while this window serves another
 * instance. Only a window scoped to a peer keeps this machine's id on a
 * link; the main window reads it as a bare local link.
 */
export function threadLinkNamesThisMachine(
  link: Pick<ResolvedThreadLink, "instanceId">,
  localInstanceId: FederationInstanceId | undefined,
): boolean {
  return Boolean(link.instanceId) && link.instanceId === localInstanceId;
}

/**
 * The link and window target a read about a linked thread goes through.
 * Readers send a link with an owner to that owner and a bare link to the
 * window's instance, so a link naming this machine is read as bare with no
 * window target: on this machine, never on the peer a window serves.
 */
export function threadLinkReadScope<T extends Pick<ResolvedThreadLink, "instanceId">>(
  link: T,
  localInstanceId: FederationInstanceId | undefined,
): { link: T; windowTarget: ReturnType<typeof readRendererFederationTarget> } {
  return threadLinkNamesThisMachine(link, localInstanceId)
    ? { link: { ...link, instanceId: undefined }, windowTarget: undefined }
    : { link, windowTarget: readRendererFederationTarget() };
}

export type ThreadLinkContextValue = {
  /**
   * Resolves loaded or mounted-link metadata. Explicit backend identities stay
   * actionable off-page; selection resolves their existence through the owner.
   * Bare ids without known metadata remain unresolved.
   */
  resolve: (ref: ThreadLinkRef) => ResolvedThreadLink | undefined;
  openRemoteViewer: (link: ResolvedThreadLink) => void;
  show: (link: ResolvedThreadLink) => void;
  getSnapshot: (link: ResolvedThreadLink) => ResolvedThreadLink;
  subscribe: (link: ResolvedThreadLink, listener: () => void) => () => void;
  /** Resolve an encountered off-page identity once, without mounting or watching it. */
  hydrate?: (link: ResolvedThreadLink) => Promise<void>;
  /**
   * Which sidebar card a hovered or focused thread link points at. Sources
   * (`ThreadChip`, the title-bar link) write it through
   * `useThreadLinkHoverSource`; rows read it through `useThreadLinkHoverTarget`.
   * One store instance per provider, stable across membership rebuilds.
   */
  hoverTarget: ThreadLinkHoverStore;
  /**
   * The loaded navigation row a link points at, read when it is called. A
   * hover card reads it at hover time; nothing re-renders when rows change.
   */
  readSummary?: (
    link: Pick<ResolvedThreadLink, "backend" | "instanceId" | "threadId">,
  ) => NavigationThreadSummary | undefined;
  /** Every loaded navigation row, read when it is called, as `readSummary` is. */
  readLoadedThreads?: () => readonly NavigationThreadSummary[];
  /** This machine's federation instance id, once federation health reports it. */
  localInstanceId?: FederationInstanceId;
};

export type ThreadLinkHoverTarget = Pick<
  ResolvedThreadLink,
  "backend" | "instanceId" | "threadId"
>;

/**
 * The key a hovered link is matched against a sidebar card by. Same shape as
 * the row's own identity key, including its federation owner when remote, so
 * a link cannot light up a colliding local or sibling-instance row.
 */
function threadLinkHoverKey(link: ThreadLinkHoverTarget): string {
  return link.instanceId
    ? federatedThreadIdentityKey({
        backend: link.backend,
        target: { scope: "remote", instanceId: link.instanceId },
        threadId: link.threadId,
      })
    : buildThreadIdentityKey(link.backend, link.threadId);
}

/**
 * Hover state is a separate store from the metadata store: it changes on
 * every pointer enter/leave, and only the row it names (plus the one it just
 * left) should re-render — not the provider, and not the transcript.
 * Listeners are partitioned by thread key for that reason.
 *
 * Owner-aware: hover and keyboard focus are independent inputs from
 * different elements, so several sources can hold a target at once (a
 * Tab-focused chip while the pointer crosses another). Each source registers
 * under its own owner token; the most recently set owner wins, and clearing
 * an owner falls back to whoever else still holds one rather than wiping the
 * slot — a chip's mouseleave never darkens a highlight the focused title link
 * still owns.
 */
export class ThreadLinkHoverStore {
  /** Owner → key, in set order; the last entry is the current target. */
  private holders = new Map<object, string>();
  private currentKey: string | undefined;
  private listeners = new Map<string, Set<() => void>>();

  get(): string | undefined {
    return this.currentKey;
  }

  set(owner: object, target: ThreadLinkHoverTarget): void {
    const key = threadLinkHoverKey(target);
    // Re-insert so a re-set moves this owner to the most-recent position.
    this.holders.delete(owner);
    this.holders.set(owner, key);
    this.recompute();
  }

  clear(owner: object): void {
    if (this.holders.delete(owner)) {
      this.recompute();
    }
  }

  subscribe(key: string, listener: () => void): () => void {
    const listeners = this.listeners.get(key) ?? new Set();
    listeners.add(listener);
    this.listeners.set(key, listeners);
    return () => {
      listeners.delete(listener);
      if (listeners.size === 0) {
        this.listeners.delete(key);
      }
    };
  }

  private recompute(): void {
    let nextKey: string | undefined;
    for (const key of this.holders.values()) {
      nextKey = key;
    }
    if (nextKey === this.currentKey) {
      return;
    }
    const previousKey = this.currentKey;
    this.currentKey = nextKey;
    for (const key of [previousKey, nextKey]) {
      if (key === undefined) continue;
      for (const listener of this.listeners.get(key) ?? []) {
        listener();
      }
    }
  }
}

function threadLinkKey(
  link: Pick<ResolvedThreadLink, "backend" | "instanceId" | "threadId">,
): string {
  return `${link.instanceId ?? "local"}:${buildThreadIdentityKey(
    link.backend,
    link.threadId,
  )}`;
}

function threadSummaryLink(thread: NavigationThreadSummary): ResolvedThreadLink {
  const target = thread.federation?.ref.target;
  return {
    backend: thread.source,
    inThreadList: true,
    ...(target?.scope === "remote" ? { instanceId: target.instanceId } : {}),
    ...(thread.federation?.instanceLabel
      ? { instanceLabel: thread.federation.instanceLabel }
      : {}),
    threadId: thread.id,
    title: thread.title,
    titleSource: thread.titleSource,
    gitBranch: thread.gitBranch,
    linkedDirectories: thread.linkedDirectories,
  };
}

function sameThreadLink(
  left: ResolvedThreadLink | undefined,
  right: ResolvedThreadLink,
): boolean {
  return Boolean(
    left
    && left.title === right.title
    && left.titleSource === right.titleSource
    && left.instanceLabel === right.instanceLabel
    && left.gitBranch === right.gitBranch
    && linkedDirectoryMetadata(left.linkedDirectories)
      === linkedDirectoryMetadata(right.linkedDirectories)
  );
}

function linkedDirectoryMetadata(
  directories: LinkedDirectorySummary[] | undefined,
): string {
  return JSON.stringify(
    (directories ?? []).map((directory) => [
      directory.id,
      directory.label,
      directory.kind,
      directory.path,
      directory.worktreePath ?? null,
    ]),
  );
}

function threadLinkMetadataKey(threads: NavigationThreadSummary[]): string {
  return JSON.stringify(
    threads.map((thread) => [
      thread.source,
      thread.federation?.ref.target.scope === "remote"
        ? thread.federation.ref.target.instanceId
        : null,
      thread.id,
      thread.title,
      thread.titleSource,
      thread.federation?.instanceLabel ?? null,
      thread.gitBranch ?? null,
      linkedDirectoryMetadata(thread.linkedDirectories),
    ]),
  );
}

type ThreadLinkMetadataInput = {
  backend: NavigationThreadSummary["source"];
  instanceId: string | undefined;
  threadId: string;
  title: string;
  titleSource: NavigationThreadSummary["titleSource"];
  instanceLabel: string | undefined;
  gitBranch: string | undefined;
  directories: LinkedDirectorySummary[];
};

function threadLinkMetadataInputsMatch(
  inputs: ThreadLinkMetadataInput[],
  threads: NavigationThreadSummary[],
): boolean {
  if (inputs.length !== threads.length) return false;
  for (let index = 0; index < threads.length; index++) {
    const thread = threads[index]!;
    const previous = inputs[index]!;
    const target = thread.federation?.ref.target;
    if (previous.backend !== thread.source
      || previous.instanceId !== (target?.scope === "remote" ? target.instanceId : undefined)
      || previous.threadId !== thread.id
      || previous.title !== thread.title
      || previous.titleSource !== thread.titleSource
      || previous.instanceLabel !== thread.federation?.instanceLabel
      || previous.gitBranch !== thread.gitBranch) return false;
    const directories = thread.linkedDirectories;
    if (previous.directories.length !== (directories?.length ?? 0)) return false;
    for (let directoryIndex = 0; directoryIndex < previous.directories.length; directoryIndex++) {
      const directory = directories![directoryIndex]!;
      const old = previous.directories[directoryIndex]!;
      if (old.id !== directory.id || old.label !== directory.label
        || old.kind !== directory.kind || old.path !== directory.path
        || old.worktreePath !== directory.worktreePath) return false;
    }
  }
  return true;
}

/** One committed snapshot; summary and directory objects are not identity tokens. */
function useThreadLinkMetadataKey(threads: NavigationThreadSummary[]): string {
  const cache = useRef<{ inputs: ThreadLinkMetadataInput[]; key: string } | null>(null);
  const previous = cache.current;
  const next = previous && threadLinkMetadataInputsMatch(previous.inputs, threads)
    ? previous
    : {
        inputs: threads.map((thread) => {
          const target = thread.federation?.ref.target;
          return {
            backend: thread.source,
            instanceId: target?.scope === "remote" ? target.instanceId : undefined,
            threadId: thread.id,
            title: thread.title,
            titleSource: thread.titleSource,
            instanceLabel: thread.federation?.instanceLabel,
            gitBranch: thread.gitBranch,
            directories: (thread.linkedDirectories ?? []).map((directory) => ({
              id: directory.id,
              label: directory.label,
              kind: directory.kind,
              path: directory.path,
              worktreePath: directory.worktreePath,
            })),
          };
        }),
        key: threadLinkMetadataKey(threads),
      };
  // An abandoned render must not become the baseline for a later commit.
  useLayoutEffect(() => { cache.current = next; }, [next]);
  return next.key;
}

type ThreadLinkMembershipInput = Pick<ThreadLinkMetadataInput, "backend" | "instanceId" | "threadId">;

function threadLinkMembershipInputsMatch(
  inputs: ThreadLinkMembershipInput[],
  threads: NavigationThreadSummary[],
): boolean {
  if (inputs.length !== threads.length) return false;
  for (let index = 0; index < threads.length; index++) {
    const thread = threads[index]!;
    const previous = inputs[index]!;
    const target = thread.federation?.ref.target;
    if (previous.backend !== thread.source
      || previous.instanceId !== (target?.scope === "remote" ? target.instanceId : undefined)
      || previous.threadId !== thread.id) return false;
  }
  return true;
}

function indexThreadLinkMembership(threads: NavigationThreadSummary[]) {
  const firstRow = new Map<string, number>();
  const keys: string[] = [];
  const inputs: ThreadLinkMembershipInput[] = [];
  for (const [index, thread] of threads.entries()) {
    const target = thread.federation?.ref.target;
    const identity = {
      backend: thread.source,
      instanceId: target?.scope === "remote" ? target.instanceId : undefined,
      threadId: thread.id,
    };
    const key = threadLinkKey(identity);
    keys.push(key);
    if (!firstRow.has(key)) firstRow.set(key, index);
    inputs.push(identity);
  }
  // Summary reads follow page order. Context invalidation follows membership,
  // including duplicates, independently of their order.
  return { inputs, firstRow, key: keys.sort().join("\u0000") };
}

/** One committed inventory; metadata churn must not rebuild membership keys. */
function useThreadLinkMembership(threads: NavigationThreadSummary[]) {
  const cache = useRef<ReturnType<typeof indexThreadLinkMembership> | null>(null);
  const previous = cache.current;
  const next = previous && threadLinkMembershipInputsMatch(previous.inputs, threads)
    ? previous
    : indexThreadLinkMembership(threads);
  useLayoutEffect(() => { cache.current = next; }, [next]);
  return next;
}

/**
 * A narrowly-scoped external store for mutable thread-link metadata.
 *
 * The surrounding context stays stable when only a title or branch changes,
 * so the open transcript does not re-render and re-parse all of its markdown.
 * Subscribers are partitioned by thread identity, which means a rename wakes
 * only chips that point at that thread.
 */
class ThreadLinkMetadataStore {
  private links = new Map<string, ResolvedThreadLink>();
  private listeners = new Map<string, Set<() => void>>();
  private mountedLocalKeysById = new Map<string, Set<string>>();
  private admittedKeys = new Set<string>();

  constructor(threads: NavigationThreadSummary[]) {
    for (const thread of threads) {
      const link = threadSummaryLink(thread);
      this.links.set(threadLinkKey(link), observeThreadTitle(link));
      this.admittedKeys.add(threadLinkKey(link));
    }
  }

  getSnapshot(fallback: ResolvedThreadLink): ResolvedThreadLink {
    const key = threadLinkKey(fallback);
    const cached = this.links.get(key);
    // An owner-backed surface can supply a newer title while this thread is
    // off-page. Retained navigation metadata must not freeze that label.
    if (fallback.titleOrigin === "owner"
      && !this.admittedKeys.has(key) && !fallback.inThreadList && fallback.title.trim()) {
      if (fallback.titleCaptureGeneration === undefined || !cached?.title.trim()
        || cached.titleSource === "fallback" || threadTitleGeneration(cached) < fallback.titleCaptureGeneration) {
        return fallback;
      }
    }
    return cached ?? fallback;
  }

  getMountedLink(ref: ThreadLinkRef): ResolvedThreadLink | undefined {
    const { backend, instanceId, threadId } = ref;
    const key = backend
      ? threadLinkKey({ backend, instanceId, threadId })
      : this.mountedLocalKeysById.get(threadId)?.values().next().value;
    if (key === undefined || !this.listeners.has(key)) return undefined;
    const link = this.links.get(key);
    return link?.threadId === threadId && link.instanceId === instanceId && (!backend || link.backend === backend)
      ? link : undefined;
  }

  subscribe(link: ResolvedThreadLink, listener: () => void): () => void {
    const key = threadLinkKey(link);
    let listeners = this.listeners.get(key);
    if (!listeners) {
      listeners = new Set();
      this.listeners.set(key, listeners);
      if (!link.instanceId) {
        // A bare local id resolves to the first still-mounted backend.
        const keys = this.mountedLocalKeysById.get(link.threadId) ?? new Set<string>();
        keys.add(key);
        this.mountedLocalKeysById.set(link.threadId, keys);
      }
    }
    listeners.add(listener);
    if (!this.links.has(key)) {
      // A subscription seeds thread facts, which are shared by every link to
      // the thread, including links with different message anchors.
      this.links.set(key, link.messageId ? { ...link, messageId: undefined } : link);
    }

    return () => {
      listeners.delete(listener);
      if (listeners.size === 0) {
        this.listeners.delete(key);
        if (!link.instanceId) {
          const keys = this.mountedLocalKeysById.get(link.threadId);
          keys?.delete(key);
          if (keys?.size === 0) this.mountedLocalKeysById.delete(link.threadId);
        }
        if (!this.admittedKeys.has(key)) {
          this.links.delete(key);
        }
      }
    };
  }

  async hydrate(link: ResolvedThreadLink, load: () => Promise<ThreadLinkRow | undefined>): Promise<void> {
    const key = threadLinkKey(link);
    const previous = this.links.get(key);
    const row = await load();
    // A navigation page that arrived while this read ran is newer. An
    // unmounted chip must not leave unbounded metadata in this store either.
    if (!row || this.links.get(key) !== previous || this.admittedKeys.has(key) || !this.listeners.has(key)) return;
    const next: ResolvedThreadLink = {
      ...link,
      // A cached thread name is shared by links to different messages.
      messageId: undefined,
      title: row.title,
      titleSource: row.titleSource,
      gitBranch: row.gitBranch,
      linkedDirectories: row.linkedDirectories,
      ...(row.federation?.instanceLabel ? { instanceLabel: row.federation.instanceLabel } : {}),
    };
    const generation = threadTitleGeneration(row);
    if (generation < threadTitleGeneration(previous)) return;
    if (sameThreadLink(previous, next) && generation === threadTitleGeneration(previous)) return;
    this.links.set(key, observeThreadTitle(next, generation));
    for (const listener of this.listeners.get(key) ?? []) listener();
  }

  update(threads: NavigationThreadSummary[]): void {
    const nextLinks = new Map<string, ResolvedThreadLink>();
    const changedKeys = new Set<string>();

    for (const thread of threads) {
      const nextLink = threadSummaryLink(thread);
      const key = threadLinkKey(nextLink);
      const previousLink = this.links.get(key);
      const unchanged = sameThreadLink(previousLink, nextLink);
      const admitted = this.admittedKeys.has(key);
      nextLinks.set(key, unchanged && previousLink && admitted ? previousLink : observeThreadTitle(nextLink));
      if (!unchanged || !admitted) {
        changedKeys.add(key);
      }
    }

    this.admittedKeys = new Set(nextLinks.keys());
    for (const [key, link] of this.links) {
      if (!nextLinks.has(key)) {
        // Page omission is not deletion. Retain only metadata with a mounted
        // subscriber; the last unsubscribe releases off-page metadata.
        if (this.listeners.has(key)) {
          nextLinks.set(key, link);
        } else {
          changedKeys.add(key);
        }
      }
    }

    this.links = nextLinks;
    for (const key of changedKeys) {
      for (const listener of this.listeners.get(key) ?? []) {
        listener();
      }
    }
  }
}

/**
 * Absent by default. `ThreadMarkdown` also renders in the Activity, Changelog,
 * and markdown-file windows, which have no thread navigation — there, links
 * degrade to plain text instead of forcing every surface to thread an
 * `onShowThread` prop down five component layers.
 */
const ThreadLinkContext = createContext<ThreadLinkContextValue | undefined>(undefined);

/**
 * This machine's federation instance id, apart from the link context: that
 * value rebuilds on every membership change, and a transcript that needs
 * only the id must not re-render with it.
 */
const ThreadLinkLocalInstanceContext = createContext<FederationInstanceId | undefined>(undefined);

export function useThreadLinkLocalInstanceId(): FederationInstanceId | undefined {
  return useContext(ThreadLinkLocalInstanceContext);
}

export function useThreadLinks(): ThreadLinkContextValue | undefined {
  return useContext(ThreadLinkContext);
}

export function useLiveThreadLink(link: ResolvedThreadLink): ResolvedThreadLink {
  const links = useThreadLinks();
  const linkRef = useRef(link);
  linkRef.current = link;
  const subscribeToLink = links?.subscribe;
  const subscribe = useCallback(
    (listener: () => void) => subscribeToLink?.(link, listener) ?? (() => {}),
    [link, subscribeToLink],
  );
  const getSnapshot = useCallback(
    () => links?.getSnapshot(link) ?? link,
    [link, links],
  );

  const liveLink = useSyncExternalStore(
    subscribe,
    getSnapshot,
    () => link,
  );
  const identity = threadLinkKey(link);
  const hydrate = links?.hydrate;
  const offPage = !link.inThreadList && !links?.readSummary?.(link);
  useEffect(() => {
    if (offPage) {
      // Only encountering this identity or losing its row calls for a read.
      // Failures stay retryable when the operator opens the card.
      void hydrate?.(linkRef.current).catch(() => {});
    }
  }, [hydrate, identity, offPage]);
  return useMemo(
    () => link.messageId
      ? { ...liveLink, messageId: link.messageId }
      : liveLink,
    [link.messageId, liveLink],
  );
}

/**
 * Whether a hovered or focused thread link currently points at `threadKey`.
 * Subscribes per row, so only the rows whose answer flips re-render. Always
 * false outside a `ThreadLinkProvider`.
 */
export function useThreadLinkHoverTarget(threadKey: string): boolean {
  // The store is a stable per-provider instance, so these deps do not churn
  // when the context value is rebuilt on a membership change.
  const store = useThreadLinks()?.hoverTarget;
  const subscribe = useCallback(
    (listener: () => void) => store?.subscribe(threadKey, listener) ?? (() => {}),
    [store, threadKey],
  );
  const getSnapshot = useCallback(
    () => store?.get() === threadKey,
    [store, threadKey],
  );
  return useSyncExternalStore(subscribe, getSnapshot, () => false);
}

/**
 * Whether focus on `element` should be treated as visible keyboard focus.
 * Focus also arrives programmatically (a context menu returning focus to its
 * invoker, Chromium re-dispatching focus to the active element when the
 * window is re-activated) with the pointer nowhere near the link; lighting a
 * sidebar card then reads as a stuck highlight. `:focus-visible` is the
 * platform's own answer to "did the user get here by keyboard".
 */
type HoverSourceOwner = { active: boolean };

function isFocusVisible(element: Element): boolean {
  try {
    return element.matches(":focus-visible");
  } catch {
    return true;
  }
}

/**
 * The write side of the hover-target store, for an element that links to a
 * thread. Returns handlers to wire to the link's pointer and focus events;
 * the highlight is released on pointerleave/blur, on unmount, and is re-pointed
 * in place if `target` changes while the pointer still rests on the link
 * (the title-bar link after a thread switch). Inert outside a provider.
 *
 * The pointer and focus are **independent** inputs and register as separate
 * owners, because either can outlive the other on the same link: a pointer
 * drifting off a Tab-focused link, or the blur Chromium delivers when the
 * window is deactivated under a resting pointer. A shared owner would let
 * whichever input ended first darken the row the other still holds.
 *
 * Each owner is distinct in the store, so releasing here never darkens a
 * highlight another link holds either.
 */
export function useThreadLinkHoverSource(
  target: ThreadLinkHoverTarget | undefined,
): {
  showFromPointer: (event: ReactPointerEvent<HTMLElement>) => void;
  hideFromPointer: (event: Pick<PointerEvent, "pointerId">) => void;
  /** Gated on visible keyboard focus — wire to `onFocus`. */
  showFromFocus: (element: Element) => void;
  hideFromFocus: () => void;
  /** Drop both inputs at once, for a link that was just activated. */
  release: () => void;
} {
  const store = useThreadLinks()?.hoverTarget;
  // Each owner token doubles as its own "am I currently showing" flag, so the
  // re-point effect below can tell a resting input from an idle one.
  const pointerOwnerRef = useRef<HoverSourceOwner>({ active: false });
  const focusOwnerRef = useRef<HoverSourceOwner>({ active: false });
  const pointerWatchRef = useRef<{ pointerId: number; stop: () => void } | undefined>(undefined);
  const storeRef = useRef(store);
  storeRef.current = store;
  const targetRef = useRef(target);
  targetRef.current = target;
  const targetKey = target ? threadLinkHoverKey(target) : undefined;
  const mountedRef = useRef(true);

  const showOwner = useCallback((owner: HoverSourceOwner) => {
    owner.active = true;
    const current = targetRef.current;
    if (current) {
      storeRef.current?.set(owner, current);
    }
  }, []);
  const hideOwner = useCallback((owner: HoverSourceOwner) => {
    owner.active = false;
    storeRef.current?.clear(owner);
  }, []);

  const releasePointer = useCallback(() => {
    pointerWatchRef.current?.stop();
    pointerWatchRef.current = undefined;
    hideOwner(pointerOwnerRef.current);
  }, [hideOwner]);
  const hideFromPointer = useCallback((event: Pick<PointerEvent, "pointerId">) => {
    if (pointerWatchRef.current?.pointerId === event.pointerId) {
      releasePointer();
    }
  }, [releasePointer]);
  const showFromPointer = useCallback((event: ReactPointerEvent<HTMLElement>) => {
    // Touch contact dispatches pointerenter even though it cannot hover.
    if (!storeRef.current || event.pointerType === "touch") return;
    pointerWatchRef.current?.stop();
    const { pointerId } = event;
    const source = event.currentTarget;
    const sourceDocument = source.ownerDocument;
    // If pointerleave is lost, the same pointer's next outside event can
    // still end the hover before a click retargets the title link.
    const releaseOutsideSource = (event: PointerEvent): void => {
      if (!source.contains(event.target as Node)) {
        hideFromPointer(event);
      }
    };
    sourceDocument.addEventListener("pointerover", releaseOutsideSource, true);
    sourceDocument.addEventListener("pointerdown", releaseOutsideSource, true);
    pointerWatchRef.current = {
      pointerId,
      stop: () => {
        sourceDocument.removeEventListener("pointerover", releaseOutsideSource, true);
        sourceDocument.removeEventListener("pointerdown", releaseOutsideSource, true);
      },
    };
    showOwner(pointerOwnerRef.current);
  }, [hideFromPointer, showOwner]);
  const hideFromFocus = useCallback(
    () => hideOwner(focusOwnerRef.current),
    [hideOwner],
  );
  const showFromFocus = useCallback(
    (element: Element) => {
      // Read `:focus-visible` once the focus dispatch has settled rather than
      // mid-event: an element that lost focus again in between simply no
      // longer matches, and an unmounted source stays silent.
      queueMicrotask(() => {
        if (mountedRef.current && isFocusVisible(element)) {
          showOwner(focusOwnerRef.current);
        }
      });
    },
    [showOwner],
  );
  const release = useCallback(() => {
    releasePointer();
    hideFromFocus();
  }, [releasePointer, hideFromFocus]);

  // The link's target changed under a resting pointer or focus: follow it, so
  // the row that is lit is always the one activation would open.
  useEffect(() => {
    for (const owner of [pointerOwnerRef.current, focusOwnerRef.current]) {
      if (!owner.active) {
        continue;
      }
      const current = targetRef.current;
      if (current) {
        storeRef.current?.set(owner, current);
      } else {
        storeRef.current?.clear(owner);
      }
    }
  }, [targetKey]);

  // A link can unmount under the pointer (its message re-renders, the
  // transcript navigates away) without ever seeing mouseleave.
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      release();
    };
  }, [release]);

  return { showFromPointer, hideFromPointer, showFromFocus, hideFromFocus, release };
}

export function ThreadLinkProvider(props: {
  children: ReactNode;
  /**
   * This machine's federation instance id. The main window reads a link
   * naming it as a bare local link; a window serving a peer keeps the id,
   * and the thread opens in the main window.
   */
  localInstanceId?: FederationInstanceId;
  onOpenRemoteViewer?: (request: {
    backend: AppServerBackendKind;
    instanceId: FederationInstanceId;
    instanceLabel?: string;
    messageId?: string;
    threadId: string;
  }) => void;
  onShowThread: (request: {
    backend: AppServerBackendKind;
    instanceId?: FederationInstanceId;
    instanceLabel?: string;
    inThreadList?: boolean;
    messageId?: string;
    threadId: string;
  }) => void;
  threads: NavigationThreadSummary[];
}) {
  const { localInstanceId, onShowThread, threads } = props;
  const metadataStoreRef = useRef<ThreadLinkMetadataStore | null>(null);
  if (!metadataStoreRef.current) {
    metadataStoreRef.current = new ThreadLinkMetadataStore(threads);
  }
  const metadataStore = metadataStoreRef.current;
  const hoverStoreRef = useRef<ThreadLinkHoverStore | null>(null);
  if (!hoverStoreRef.current) {
    hoverStoreRef.current = new ThreadLinkHoverStore();
  }
  const hoverStore = hoverStoreRef.current;
  // A navigation patch can replace every summary. Only membership changes
  // rebuild transcript context; the metadata store delivers title changes
  // directly to chips, and the index reads each current summary by position.
  const { key: membershipKey, firstRow } = useThreadLinkMembership(threads);
  const inventory = useRef({ threads, firstRow });
  inventory.current = { threads, firstRow };
  const metadataKey = useThreadLinkMetadataKey(threads);

  useLayoutEffect(() => {
    const api = getDesktopApi();
    if (api) observeThreadLinkRows(api, threads, readRendererFederationTarget());
  }, [threads]);

  useLayoutEffect(() => {
    metadataStore.update(inventory.current.threads);
  }, [metadataKey, metadataStore]);

  // Read the latest inputs through refs so the value can be rebuilt from
  // current data at each membership change without listing them as deps.
  const onShowThreadRef = useRef(onShowThread);
  onShowThreadRef.current = onShowThread;
  const onOpenRemoteViewerRef = useRef(props.onOpenRemoteViewer);
  onOpenRemoteViewerRef.current = props.onOpenRemoteViewer;

  // Page membership can change while a chip stays mounted. Keep its subscription
  // alive across that change so the last loaded title survives page-out.
  const subscribe = useCallback((link: ResolvedThreadLink, listener: () => void) =>
    metadataStore.subscribe(link, listener), [metadataStore]);

  const hydrate = useCallback(async (link: ResolvedThreadLink) => {
    const api = getDesktopApi();
    if (!api?.getNavigationQueryPage) return;
    const scope = threadLinkReadScope(link, localInstanceId);
    await metadataStore.hydrate(link, () => readThreadLinkRow(api, scope.link, scope.windowTarget));
  }, [localInstanceId, metadataStore]);

  const value = useMemo<ThreadLinkContextValue>(() => {
    const byThreadId = new Map<string, ResolvedThreadLink>();
    const byIdentity = new Map<string, ResolvedThreadLink>();
    const byFederatedIdentity = new Map<string, ResolvedThreadLink>();

    for (const thread of inventory.current.threads) {
      const link = threadSummaryLink(thread);
      if (link.instanceId) {
        byFederatedIdentity.set(threadLinkKey(link), link);
      } else {
        byIdentity.set(buildThreadIdentityKey(thread.source, thread.id), link);
      }
      // Thread ids are backend-generated and effectively unique, so a bare
      // `pwragent://thread/<id>` resolves without a backend hint. If two
      // backends ever collide on an id, the explicit `?backend=` form wins.
      const existingByThreadId = byThreadId.get(thread.id);
      if (!existingByThreadId || (!link.instanceId && existingByThreadId.instanceId)) {
        byThreadId.set(thread.id, link);
      }
    }

    return {
      openRemoteViewer(link) {
        if (!link.instanceId) {
          return;
        }
        onOpenRemoteViewerRef.current?.({
          backend: link.backend,
          instanceId: link.instanceId,
          ...(link.instanceLabel ? { instanceLabel: link.instanceLabel } : {}),
          ...(link.messageId ? { messageId: link.messageId } : {}),
          threadId: link.threadId,
        });
      },
      resolve(ref) {
        // A remote transcript can link back to this viewer. Canonicalize its
        // explicit owner before metadata lookup and fallback construction so
        // title updates, hover targets and navigation all use the local key.
        // A window serving a peer reads a bare link on that peer, so there
        // the link keeps naming this machine.
        if (
          ref.instanceId
          && ref.instanceId === localInstanceId
          && !readRendererFederationTarget()
        ) {
          ref = { ...ref, instanceId: undefined };
        }
        let resolved: ResolvedThreadLink | undefined;
        if (ref.instanceId) {
          if (!ref.backend) {
            return undefined;
          }
          resolved = byFederatedIdentity.get(threadLinkKey({
            backend: ref.backend,
            instanceId: ref.instanceId,
            threadId: ref.threadId,
          }));
        } else if (ref.backend) {
          resolved = byIdentity.get(
            buildThreadIdentityKey(ref.backend, ref.threadId),
          );
        } else {
          resolved = byThreadId.get(ref.threadId);
        }

        // The maps above are rebuilt only when membership changes, so their
        // metadata may predate a live rename. Resolve through the mutable store
        // before returning a value to one-shot consumers such as the composer.
        resolved ??= metadataStore.getMountedLink(ref);
        if (!resolved && ref.backend) {
          return {
            backend: ref.backend,
            ...(ref.instanceId ? { instanceId: ref.instanceId } : {}),
            ...(ref.messageId ? { messageId: ref.messageId } : {}),
            threadId: ref.threadId,
            title: "",
          };
        }
        if (!resolved) {
          return undefined;
        }
        const liveResolved = metadataStore.getSnapshot(resolved);
        return liveResolved.messageId === ref.messageId
          ? liveResolved
          : { ...liveResolved, messageId: ref.messageId };
      },
      show(link) {
        if (threadLinkNamesThisMachine(link, localInstanceId)) {
          // A window serving a peer reads a bare link on that peer, so this
          // machine's thread opens in the main window. The main window shows
          // it itself, as the bare local link it is.
          if (readRendererFederationTarget()) {
            void getDesktopApi()?.openThreadInMainWindow?.({
              backend: link.backend,
              ...(link.messageId ? { messageId: link.messageId } : {}),
              threadId: link.threadId,
            });
            return;
          }
          link = { ...link, instanceId: undefined };
        }
        onShowThreadRef.current({
          backend: link.backend,
          ...(link.instanceId ? { instanceId: link.instanceId } : {}),
          ...(link.instanceLabel ? { instanceLabel: link.instanceLabel } : {}),
          ...(link.instanceId && link.inThreadList ? { inThreadList: true } : {}),
          ...(link.messageId ? { messageId: link.messageId } : {}),
          threadId: link.threadId,
        });
      },
      getSnapshot(link) {
        return metadataStore.getSnapshot(link);
      },
      subscribe,
      hydrate,
      hoverTarget: hoverStore,
      readSummary(link) {
        const instanceId = link.instanceId === localInstanceId ? undefined : link.instanceId;
        const key = threadLinkKey({ backend: link.backend, instanceId, threadId: link.threadId });
        const { firstRow, threads } = inventory.current;
        const index = firstRow.get(key);
        return index === undefined ? undefined : threads[index];
      },
      readLoadedThreads() {
        return inventory.current.threads;
      },
      ...(localInstanceId ? { localInstanceId } : {}),
    };
    // Rebuild when membership or the viewer identity changes; refs carry
    // fresh metadata and callbacks without invalidating the whole transcript.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [hoverStore, hydrate, localInstanceId, membershipKey, metadataStore, subscribe]);

  return (
    <ThreadLinkContext.Provider value={value}>
      <ThreadLinkLocalInstanceContext.Provider value={localInstanceId}>
        {props.children}
      </ThreadLinkLocalInstanceContext.Provider>
    </ThreadLinkContext.Provider>
  );
}

/**
 * Resolve an href that may be a `pwragent://thread/…` link.
 */
export function resolveThreadHref(
  href: string,
  links: ThreadLinkContextValue | undefined,
  source?: ThreadLinkSource,
): ResolvedThreadLink | undefined {
  const ref = parseThreadUrl(href);
  if (!ref || !links) {
    return undefined;
  }

  return links.resolve(qualifyThreadLinkRef(ref, source));
}

/** A standalone id needs a match in the thread inventory or mounted chips. */
export function resolveThreadIdText(
  text: string,
  links: ThreadLinkContextValue | undefined,
): ResolvedThreadLink | undefined {
  const threadId = text.trim();
  return links && isThreadLinkId(threadId) ? links.resolve({ threadId }) : undefined;
}

/** The bridge preserves inline shorthand verbatim, so both copies use the transcript's owner. */
export function resolveTranscriptThreadIdText(
  text: string,
  links: ThreadLinkContextValue | undefined,
  source?: ThreadLinkSource,
): ResolvedThreadLink | undefined {
  if (!links) return undefined;
  const identity = parseThreadIdentityKey(text.trim());
  if (!identity) return resolveThreadIdText(text, links);
  return isThreadLinkId(identity.threadId)
    ? links.resolve({ ...identity, instanceId: source?.instanceId })
    : undefined;
}

function qualifyThreadLinkRef(
  ref: ThreadLinkRef,
  source: ThreadLinkSource | undefined,
): ThreadLinkRef {
  if (!source || ref.instanceId) {
    return ref;
  }

  if (source.authoredHere) {
    const { instanceId } = source.authoredHere;
    return instanceId ? { ...ref, instanceId } : ref;
  }

  return { ...ref, backend: ref.backend ?? source.backend, instanceId: source.instanceId };
}
