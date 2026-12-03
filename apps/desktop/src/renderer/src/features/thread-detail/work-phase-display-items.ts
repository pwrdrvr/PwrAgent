import type {
  AppServerBackendKind,
  AppServerThreadActivityEntry,
  AppServerThreadEntry,
} from "@pwragent/shared/contracts/normalized-app-server";
import { classifyExplorationLabel } from "@pwragent/shared/command-action-labels";
import { codexBrowserCompletionActivity } from "./codex-browser-completion";
import {
  isPullRequestWatchToolDetail,
  isThreadReferenceToolDetail,
} from "./TranscriptCommandOutput";

export type WorkPhaseDisplayItem =
  | { type: "entry"; entry: AppServerThreadEntry }
  | { type: "activityRun"; id: string; entries: AppServerThreadActivityEntry[] };

type ActivityRunDisplayItem = Extract<WorkPhaseDisplayItem, { type: "activityRun" }>;

const activityRunCache = new WeakMap<
  AppServerThreadActivityEntry,
  ActivityRunDisplayItem
>();

/**
 * What an open work group draws. Consecutive one-call tool activities become
 * one run of rows, the way a batched call's activity lists its rows, so a
 * model that makes one tool call per step reads the same as one that batches
 * them. Every other entry keeps its own presentation, header included.
 *
 * Unchanged earlier runs reuse their cached item and `entries` array identity
 * so streaming deltas at the tail of an expanded active work group do not
 * invalidate `React.memo(TranscriptActivityRun)` across earlier runs.
 */
export function buildWorkPhaseDisplayItems(
  entries: readonly AppServerThreadEntry[],
): WorkPhaseDisplayItem[] {
  const items: WorkPhaseDisplayItem[] = [];
  let run: AppServerThreadActivityEntry[] = [];
  const flushRun = (): void => {
    const first = run[0];
    if (first) {
      const cached = activityRunCache.get(first);
      if (
        cached
        && cached.entries.length === run.length
        && cached.entries.every((entry, index) => entry === run[index])
      ) {
        items.push(cached);
      } else {
        const next: ActivityRunDisplayItem = {
          type: "activityRun",
          id: `activity-run:${first.id}`,
          entries: run,
        };
        activityRunCache.set(first, next);
        items.push(next);
      }
    }
    run = [];
  };

  for (const entry of entries) {
    if (isRunnableToolActivity(entry)) {
      run.push(entry);
      continue;
    }
    flushRun();
    items.push({ type: "entry", entry });
  }
  flushRun();
  return items;
}

/**
 * Whether an item continues the run of assistant commentary drawn just above
 * it, so it shows no "Assistant" label of its own. Anything drawn between two
 * messages, such as a tool row, a thought or a notice, starts a new run, and
 * so does a message with its own provenance.
 */
export function continuesAssistantRun(
  previous: WorkPhaseDisplayItem | undefined,
  item: WorkPhaseDisplayItem,
  backend: AppServerBackendKind | undefined,
): boolean {
  return isPlainAssistantMessage(previous, backend)
    && isPlainAssistantMessage(item, backend);
}

function isPlainAssistantMessage(
  item: WorkPhaseDisplayItem | undefined,
  backend: AppServerBackendKind | undefined,
): boolean {
  return item?.type === "entry"
    && item.entry.type === "message"
    && item.entry.role === "assistant"
    && !item.entry.origin
    // A finished browser task draws as an activity row.
    && !codexBrowserCompletionActivity(item.entry, backend);
}

/**
 * A provider tool activity with exactly one row that renders the same as a
 * row of a batched activity. Activities that need their header keep it:
 * notices (warning tone, synthetic repair or question rows), deferred
 * details, images, and the tools with their own card (PR watch, thread
 * reads and messages).
 */
export function isRunnableToolActivity(
  entry: AppServerThreadEntry,
): entry is AppServerThreadActivityEntry {
  if (
    entry.type !== "activity"
    || entry.details.length !== 1
    || entry.detailsRef
    || entry.tone
    || entry.browserUse
    // A live bucket gains calls as the turn runs. Drawn as a row at one
    // call, it would turn into a collapsed header at the second and hide
    // the row being read.
    || entry.id.startsWith("live-tools-")
    // Compaction and provider notices keep their own header regardless of
    // summary text so they never collapse into a tool-call run.
    || entry.id.startsWith("context-compaction-")
    || entry.id.startsWith("acp-compaction:")
    || entry.id.startsWith("acp-compact:")
    || entry.id.startsWith("acp-notice:")
    || entry.id.startsWith("notice:")
  ) {
    return false;
  }
  const detail = entry.details[0];
  if (!detail || detail.images?.length || detail.fileDiff || detail.browserUse) {
    return false;
  }
  if (detail.command) {
    return !isThreadReferenceToolDetail(detail)
      && !isPullRequestWatchToolDetail(detail);
  }
  return detail.kind === "read"
    && !detail.markdown
    && classifyExplorationLabel(detail.label) !== undefined;
}
