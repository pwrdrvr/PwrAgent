import { forEachEntryOutputFile, hasOutputFiles } from "./thread-output-files";
import type {
  AppServerThreadActivityEntry,
  AppServerThreadEntry,
  AppServerThreadOutputFile,
} from "@pwragent/shared/contracts/normalized-app-server";
import {
  artifactRefsFromEntry,
  collectThreadArtifacts,
  type ThreadArtifactRecord,
} from "@pwragent/shared/thread-artifacts";
import {
  appendedTranscriptPages,
  segmentedTranscriptDisplay,
  type SegmentedTranscriptDisplay,
} from "../../lib/segmented-transcript";

import { commonTranscriptPrefixLength } from "../../lib/transcript-append";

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
  const settled: AppServerThreadEntry[] = [];
  return createEntryCollector({
    includes: (entry) => artifactRefsFromEntry(entry).length > 0,
    reset: () => { settled.length = 0; },
    fold: (entry) => { settled.push(entry); },
    collectTail: (tail) => collectThreadArtifacts(tail.length ? [...settled, ...tail] : settled),
  });
}

export function createThreadOutputFilesCollector() {
  const positions = new Map<string, number>();
  const settled: AppServerThreadOutputFile[] = [];
  return createEntryCollector({
    includes: hasOutputFiles,
    reset: () => {
      positions.clear();
      settled.length = 0;
    },
    fold: (entry) => forEachEntryOutputFile(entry, (key, file) => {
      const position = positions.get(key);
      if (position === undefined) {
        positions.set(key, settled.length);
        settled.push(file);
      } else {
        settled[position] = file;
      }
    }),
    collectTail: (tail) => {
      const files = settled.slice();
      const tailFiles = new Map<string, AppServerThreadOutputFile>();
      for (const entry of tail) forEachEntryOutputFile(entry, (key, file) => tailFiles.set(key, file));
      for (const [key, file] of tailFiles) {
        const position = positions.get(key);
        if (position === undefined) files.push(file);
        else files[position] = file;
      }
      return files;
    },
  });
}

function createEntryCollector<T>(index: {
  includes(entry: AppServerThreadEntry): boolean;
  reset(): void;
  fold(entry: AppServerThreadEntry): void;
  collectTail(tail: AppServerThreadEntry[]): T[];
}) {
  let foldedHistory: SegmentedTranscriptDisplay | undefined;
  let foldedCount = 0;
  let previousPlain: readonly AppServerThreadEntry[] | undefined;
  let settledChanged = true;
  let lastTail: AppServerThreadEntry[] = [];
  let lastRecords: T[] = [];

  const reset = (): void => {
    foldedHistory = undefined;
    foldedCount = 0;
    previousPlain = undefined;
    index.reset();
    settledChanged = true;
  };

  const prefixUnchanged = (entries: readonly AppServerThreadEntry[]): boolean => {
    if (!previousPlain || entries.length < foldedCount) return false;
    const shared = commonTranscriptPrefixLength(previousPlain, entries);
    // A late notification can replace any historical call, including a row between sampled anchors.
    for (let index = shared; index < foldedCount; index++) {
      if (previousPlain[index] !== entries[index]) return false;
    }
    return true;
  };

  const foldEntry = (entry: AppServerThreadEntry): void => {
    if (index.includes(entry)) {
      index.fold(entry);
      settledChanged = true;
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
      for (let offset = tailStart; offset < entries.length; offset += 1) {
        const entry = entries[offset]!;
        if (index.includes(entry)) {
          tailMatches.push(entry);
        }
      }
      if (
        input.livePendingEntry
        && index.includes(input.livePendingEntry)
      ) {
        tailMatches.push(input.livePendingEntry);
      }

      if (!settledChanged && sameEntries(lastTail, tailMatches)) {
        return lastRecords;
      }
      settledChanged = false;
      lastTail = tailMatches;
      lastRecords = index.collectTail(tailMatches);
      return lastRecords;
    },
  };
}
