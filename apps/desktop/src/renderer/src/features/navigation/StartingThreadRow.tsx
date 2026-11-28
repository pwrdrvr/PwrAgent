import { useEffect, useId, useRef, type CSSProperties } from "react";
import type { NavigationThreadSummary } from "@pwragent/shared/contracts/navigation";
import { BranchIcon, FolderIcon, WorktreeIcon } from "../../icons";
import { useThreadProviderLabel } from "../../lib/thread-provider-label";
import { useProviderChipNeeded } from "./provider-chip-visibility";
import { threadSummaryIdentityKey } from "../../lib/federated-thread-events";
import { isFederationViewerWindow } from "../../lib/federation-window";
import type {
  PendingLaunchpadCreation,
  SubthreadLaunchpadDraft,
} from "../../lib/useThreadNavigation";
import { ThinkingScanner } from "../thread-detail/ThinkingScanner";
import { StartupTiming } from "../composer/StartupTiming";
import { InstanceChip } from "../federation/InstanceGlyph";

/**
 * A row a list draws before its thread exists: a sub-thread still being
 * written, or a thread still starting. Both carry the keys that place them.
 */
export type PendingSidebarRow = PendingLaunchpadCreation | SubthreadLaunchpadDraft;

export function isSubthreadLaunchpadDraft(
  entry: PendingSidebarRow,
): entry is SubthreadLaunchpadDraft {
  return "kind" in entry && entry.kind === "subthread-draft";
}

/**
 * The title a pending row shows: the first meaningful line of what was typed. The draft
 * row and the starting row that replaces it both use it, so sending does not
 * rename the row.
 */
export function pendingThreadTitleLine(text: string | undefined): string {
  for (const line of text?.split("\n") ?? []) {
    const trimmed = line.trim();
    // Rich-text pastes can put list markers or Markdown separators on their
    // own line. They carry no title; continue to the actual prompt text.
    if (trimmed && !/^(?:[-*+]|#{1,6}|\d+[.)]|(?:[-*_]\s*){3,})$/.test(trimmed)) return trimmed;
  }
  return "";
}

/**
 * A thread that has been submitted but does not exist yet, drawn in the row
 * slot the thread will take when it does.
 *
 * It is a thread row in everything but data: the same card, title line, and
 * chip flow, with the working scanner in the status lane and "Starting" where
 * the time goes. When the thread lands, its real row renders in this slot and
 * this one steps aside, so nothing moves.
 *
 * The scanner is the `ThinkingScanner` every working row uses, not a spinner
 * of its own: it pins each beam to one shared clock when it mounts, so any
 * number of starting and working rows sweep together without a React tick or
 * a root CSS variable per frame.
 *
 * Not draggable and not a drop target. Pin order and sub-thread order are
 * keyed by the backend's thread id, which does not exist until the thread
 * does.
 */
export function StartingThreadRow(props: {
  creation: PendingLaunchpadCreation;
  selected: boolean;
  /**
   * The Directories lens files the row under its project, so the location
   * chip is the worktree/local glyph alone — what the landed row shows there.
   */
  locationMode: "kind" | "label";
  compact?: boolean;
  nestedDepth?: number;
  onSelect?: (creation: PendingLaunchpadCreation) => void;
}) {
  const { creation } = props;
  const selectable = creation.selectable !== false;
  const title = pendingThreadTitleLine(creation.title) || "New thread";
  const worktree = creation.launchpad.workMode === "worktree";
  const showProvider = useProviderChipNeeded(creation.launchpad.backend, creation.launchpad.model);
  const providerLabel = useThreadProviderLabel({
    source: creation.launchpad.backend,
    model: creation.launchpad.model,
  });
  const branchName = creation.launchpad.branchName?.trim();
  const remoteInstanceId = creation.target?.scope === "remote" && !isFederationViewerWindow()
    ? creation.target.instanceId
    : undefined;
  const instanceDescriptionId = useId();
  const nested = props.nestedDepth !== undefined;
  const shellRef = useRef<HTMLDivElement>(null);
  // A selected starting row sits wherever its project or parent is, which can
  // be below the fold. Show it, as selecting a thread row does.
  useEffect(() => {
    if (props.selected) shellRef.current?.scrollIntoView?.({ block: "nearest" });
  }, [props.selected]);
  return (
    <div
      ref={shellRef}
      className={`thread-row-shell thread-row-shell--starting${
        nested ? " thread-row-shell--nested" : ""
      }`}
      data-starting-thread={creation.selectionKey}
      data-starting-thread-key={creation.threadKey}
      role="listitem"
      style={
        nested && props.nestedDepth! > 1
          ? ({ "--thread-row-nested-depth": props.nestedDepth } as CSSProperties)
          : undefined
      }
    >
      <div
        className={`thread-row${props.compact ? " thread-row--compact" : ""}${
          props.selected ? " is-selected" : ""
        }`}
        onClick={selectable ? (event) => {
          if ((event.target as HTMLElement).closest("button")) return;
          props.onSelect?.(creation);
        } : undefined}
      >
        {selectable ? (
          <button
            aria-describedby={remoteInstanceId ? instanceDescriptionId : undefined}
            aria-label={`${title}, starting in ${creation.directoryLabel}`}
            aria-pressed={props.selected}
            className="thread-row__open"
            type="button"
            onClick={() => props.onSelect?.(creation)}
          />
        ) : null}
        <span className="thread-row__header">
          <span className="thread-row__heading">
            <span
              aria-label="Starting"
              className="thread-row__status-indicator thread-row__status-indicator--thinking"
              data-thread-status="starting"
              role="img"
              title="Starting"
            >
              <ThinkingScanner compact />
            </span>
            <span className="thread-row__title">{title}</span>
          </span>
          <span className="thread-row__time"><StartupTiming submittedAt={creation.submittedAt} startedAt={creation.startup?.startedAt} compact /></span>
        </span>
        <span className="thread-row__chips">
          {remoteInstanceId ? (
            <InstanceChip
              descriptionId={selectable ? instanceDescriptionId : undefined}
              instanceId={remoteInstanceId}
              label={remoteInstanceId}
            />
          ) : null}
          {showProvider ? (
            <span aria-hidden="true" className="thread-row__chip thread-row__chip--backend">
              {providerLabel}
            </span>
          ) : null}
          <span
            aria-hidden="true"
            className={`thread-row__chip${
              props.locationMode === "kind" ? " thread-row__chip--location" : ""
            }`}
          >
            <span className="thread-row__chip-icon">
              {worktree ? <WorktreeIcon size={12} /> : <FolderIcon size={12} />}
            </span>
            {props.locationMode === "label" ? (
              <span className="thread-row__chip-label">{creation.directoryLabel}</span>
            ) : null}
          </span>
          {branchName ? (
            <span aria-hidden="true" className="thread-row__chip thread-row__chip--mono">
              <span className="thread-row__chip-icon">
                <BranchIcon size={12} />
              </span>
              <span className="thread-row__chip-label">{branchName}</span>
            </span>
          ) : null}
        </span>
      </div>
    </div>
  );
}

/**
 * Starting rows whose thread has not landed in this list yet. Once the real
 * row is here it holds the slot, and drawing both would show the thread twice.
 */
export function selectUnlandedStartingThreads<Entry extends PendingSidebarRow>(
  creations: readonly Entry[] | undefined,
  renderedThreadKeys: { has: (threadKey: string) => boolean },
): Entry[] {
  return (creations ?? []).filter(
    (creation) => !creation.threadKey || !renderedThreadKeys.has(creation.threadKey),
  );
}

export function startingThreadIsSelected(entry: PendingSidebarRow, selectionKey: string | undefined): boolean {
  return selectionKey !== undefined && (selectionKey === entry.selectionKey || selectionKey === entry.threadKey);
}

export type StartingTrayEntry =
  | { kind: "thread"; thread: NavigationThreadSummary }
  | { kind: "starting"; creation: PendingSidebarRow; depth: number };

export function indexStartingSubthreads(creations: readonly PendingSidebarRow[]) {
  const byParent = new Map<string, { creation: PendingSidebarRow; order: number }[]>();
  creations.forEach((creation, order) => {
    const parentKey = creation.parentThreadKey;
    if (!parentKey) return;
    const entry = { creation, order };
    const siblings = byParent.get(parentKey);
    if (siblings) siblings.push(entry);
    else byParent.set(parentKey, [entry]);
  });
  return (trayKey: string, childKeys: readonly string[]): PendingSidebarRow[] => {
    if (!byParent.size) return [];
    const matches = [...byParent.get(trayKey) ?? []];
    for (const key of childKeys) {
      for (const entry of byParent.get(key) ?? []) matches.push(entry);
    }
    return matches.sort((left, right) => left.order - right.order).map(({ creation }) => creation);
  };
}

/**
 * Interleave starting sub-threads into a tray where their threads will land.
 * A sub-thread draft takes the same slot as the starting row it becomes.
 *
 * A sub-thread launchpad inserts its new child directly below the card that
 * opened it (`insertSubthreadIdAfter`): below the source child and its own
 * subtree, or at the top of the parent's children when the parent itself was
 * the source. `subtree` is the tray's depth-first rows and `depthOf` their
 * depth below `trayKey`.
 */
export function interleaveStartingSubthreads(params: {
  trayKey: string;
  subtree: readonly NavigationThreadSummary[];
  depthOf: (threadKey: string) => number;
  creations: readonly PendingSidebarRow[];
}): StartingTrayEntry[] {
  if (!params.creations.length) return params.subtree.map((thread) => ({ kind: "thread", thread }));
  const positions = new Map<string, number>();
  const depths: number[] = [];
  const ends: number[] = [];
  const open: number[] = [];
  params.subtree.forEach((thread, index) => {
    const key = threadSummaryIdentityKey(thread);
    const depth = params.depthOf(key);
    while (open.length && depths[open.at(-1)!]! >= depth) ends[open.pop()!] = index;
    open.push(index);
    depths.push(depth);
    if (!positions.has(key)) positions.set(key, index);
  });
  for (const index of open) ends[index] = params.subtree.length;
  const insertions = new Map<number, Extract<StartingTrayEntry, { kind: "starting" }>[]>();
  for (const creation of params.creations) {
    const parentKey = creation.parentThreadKey;
    if (!parentKey) continue;
    const parentIndex = parentKey === params.trayKey ? -1 : positions.get(parentKey);
    if (parentIndex === undefined) continue;
    const depth = parentIndex < 0 ? 1 : depths[parentIndex]! + 1;
    const source = creation.sourceThreadKey && creation.sourceThreadKey !== parentKey
      ? positions.get(creation.sourceThreadKey) : undefined;
    const at = source !== undefined && source > parentIndex && depths[source] === depth
      ? ends[source]! : parentIndex + 1;
    const entry = { kind: "starting", creation, depth } as const;
    const bucket = insertions.get(at);
    if (bucket) bucket.push(entry);
    else insertions.set(at, [entry]);
  }
  const entries: StartingTrayEntry[] = [];
  // Deeper starts are still inside any shallower source subtree ending at
  // this boundary. At the same depth, a later insertion precedes its peers.
  const emit = (index: number) => {
    const bucket = insertions.get(index);
    if (bucket) for (const entry of bucket.reverse().sort((left, right) => right.depth - left.depth)) entries.push(entry);
  };
  params.subtree.forEach((thread, index) => {
    emit(index);
    entries.push({ kind: "thread", thread });
  });
  emit(params.subtree.length);
  return entries;
}
