import { collectThreadOutputFiles, hasOutputFiles } from "./thread-output-files";
import type {
  AppServerThreadActivityEntry,
  AppServerThreadEntry,
} from "@pwragent/shared/contracts/normalized-app-server";
import {
  artifactRefsFromEntry,
  collectThreadArtifacts,
  type ThreadArtifactRecord,
} from "@pwragent/shared/thread-artifacts";
import {
  appendedTranscriptPages,
  segmentedTranscriptDisplay,
  isTranscriptAppend,
  type SegmentedTranscriptDisplay,
} from "../../lib/segmented-transcript";

const REFOLDED_TAIL_ENTRIES = 32;

export type ThreadArtifactsCollectInput = {
  entries: readonly AppServerThreadEntry[];
  livePendingEntry?: AppServerThreadActivityEntry;
};

/**
 * Stateful incremental driver for `collectThreadArtifacts`.
 *
 * `props.transcriptEntries` receives a fresh array wrapper on every streamed
 * delta while settled historical pages remain unchanged. Scanning the full
 * array on each delta would re-visit every settled entry (O(n^2) across a
 * turn). This collector caches only the settled entries that carry artifact
 * references, reusing them across streaming deltas without inspecting settled
 * history pages again.
 */
export type ThreadArtifactsCollector = {
  collect(input: ThreadArtifactsCollectInput): ThreadArtifactRecord[];
};

function sameEntries(
  left: readonly AppServerThreadEntry[],
  right: readonly AppServerThreadEntry[],
): boolean {
  if (left.length !== right.length) {
    return false;
  }
  for (let index = 0; index < left.length; index += 1) {
    if (left[index] !== right[index]) {
      return false;
    }
  }
  return true;
}

export function createThreadArtifactsCollector(): ThreadArtifactsCollector {
  return createEntryCollector((entry) => artifactRefsFromEntry(entry).length > 0, collectThreadArtifacts);
}

export function createThreadOutputFilesCollector() {
  return createEntryCollector(hasOutputFiles, collectThreadOutputFiles);
}

function createEntryCollector<T>(
  includes: (entry: AppServerThreadEntry) => boolean,
  collectRecords: (entries: readonly AppServerThreadEntry[]) => T[],
) {
  let foldedHistory: SegmentedTranscriptDisplay | undefined;
  let foldedCount = 0;
  let previousPlain: readonly AppServerThreadEntry[] | undefined;
  let foldedMatches: AppServerThreadEntry[] = [];
  let lastFolded: AppServerThreadEntry[] | undefined;
  let lastFoldedLength = 0;
  let lastTail: AppServerThreadEntry[] = [];
  let lastRecords: T[] = [];

  const reset = (): void => {
    foldedHistory = undefined;
    foldedCount = 0;
    previousPlain = undefined;
    foldedMatches = [];
  };

  const prefixUnchanged = (entries: readonly AppServerThreadEntry[]): boolean => {
    if (!previousPlain || entries.length < foldedCount) return false;
    if (previousPlain === entries || isTranscriptAppend(previousPlain, entries)) return true;
    // A late notification can replace any historical call, including a row between sampled anchors.
    for (let index = 0; index < foldedCount; index++) {
      if (previousPlain[index] !== entries[index]) return false;
    }
    return true;
  };

  const foldEntry = (entry: AppServerThreadEntry): void => {
    if (includes(entry)) {
      foldedMatches.push(entry);
    }
  };

  return {
    collect(input: ThreadArtifactsCollectInput) {
      const segments = segmentedTranscriptDisplay(input.entries);
      const entries = segments?.tail ?? input.entries;

      if (segments) {
        const previous = foldedHistory;
        const historyUnchanged =
          previous !== undefined
          && previous.activityRevision === segments.activityRevision
          && sameEntries(
            previous.historicalActivityOverlays,
            segments.historicalActivityOverlays,
          );
        const appended = historyUnchanged
          ? appendedTranscriptPages(previous.history, segments.history)
          : undefined;
        if (!appended) {
          reset();
          let page = segments.history.oldestPage;
          while (page) {
            for (const entry of segments.entriesForPage(page)) {
              foldEntry(entry);
            }
            if (page === segments.history.newestPage) {
              break;
            }
            page = page.newerPage;
          }
        } else {
          for (const page of appended) {
            for (const entry of segments.entriesForPage(page)) {
              foldEntry(entry);
            }
          }
        }
        foldedHistory = segments;
      } else {
        const reusable =
          !foldedHistory
          && prefixUnchanged(entries);
        if (!reusable) {
          reset();
        }
        const commitThrough = Math.max(
          foldedCount,
          entries.length - REFOLDED_TAIL_ENTRIES,
        );
        for (let offset = foldedCount; offset < commitThrough; offset += 1) {
          foldEntry(entries[offset]!);
        }
        foldedCount = commitThrough;
        previousPlain = entries;
      }

      const tailMatches: AppServerThreadEntry[] = [];
      const tailStart = segments ? 0 : foldedCount;
      for (let index = tailStart; index < entries.length; index += 1) {
        const entry = entries[index]!;
        if (includes(entry)) {
          tailMatches.push(entry);
        }
      }
      if (
        input.livePendingEntry
        && includes(input.livePendingEntry)
      ) {
        tailMatches.push(input.livePendingEntry);
      }

      if (lastFolded === foldedMatches && lastFoldedLength === foldedMatches.length && sameEntries(lastTail, tailMatches)) {
        return lastRecords;
      }
      lastFolded = foldedMatches;
      lastFoldedLength = foldedMatches.length;
      lastTail = tailMatches;
      lastRecords = collectRecords(tailMatches.length ? [...foldedMatches, ...tailMatches] : foldedMatches);
      return lastRecords;
    },
  };
}
