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
  type SegmentedTranscriptDisplay,
} from "../../lib/segmented-transcript";

const REFOLDED_TAIL_ENTRIES = 32;
const PREFIX_ANCHOR_SAMPLES = 16;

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
  let foldedHistory: SegmentedTranscriptDisplay | undefined;
  let foldedCount = 0;
  let prefixAnchors: Array<{ index: number; entry: AppServerThreadEntry }> = [];
  let foldedArtifactEntries: AppServerThreadEntry[] = [];
  let lastCandidateEntries: AppServerThreadEntry[] = [];
  let lastRecords: ThreadArtifactRecord[] = [];

  const reset = (): void => {
    foldedHistory = undefined;
    foldedCount = 0;
    prefixAnchors = [];
    foldedArtifactEntries = [];
  };

  const captureAnchors = (entries: readonly AppServerThreadEntry[]): void => {
    prefixAnchors = [];
    if (foldedCount === 0) {
      return;
    }
    const step = Math.max(1, Math.floor(foldedCount / PREFIX_ANCHOR_SAMPLES));
    for (let index = 0; index < foldedCount; index += step) {
      prefixAnchors.push({ index, entry: entries[index]! });
    }
    const last = foldedCount - 1;
    if (prefixAnchors[prefixAnchors.length - 1]?.index !== last) {
      prefixAnchors.push({ index: last, entry: entries[last]! });
    }
  };

  const anchorsHold = (entries: readonly AppServerThreadEntry[]): boolean =>
    prefixAnchors.every((anchor) => entries[anchor.index] === anchor.entry);

  const foldEntry = (entry: AppServerThreadEntry): void => {
    if (artifactRefsFromEntry(entry).length > 0) {
      foldedArtifactEntries.push(entry);
    }
  };

  return {
    collect(input) {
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
          && entries.length >= foldedCount
          && anchorsHold(entries);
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
        if (commitThrough > foldedCount) {
          foldedCount = commitThrough;
          captureAnchors(entries);
        }
      }

      const tailArtifactEntries: AppServerThreadEntry[] = [];
      const tailStart = segments ? 0 : foldedCount;
      for (let index = tailStart; index < entries.length; index += 1) {
        const entry = entries[index]!;
        if (artifactRefsFromEntry(entry).length > 0) {
          tailArtifactEntries.push(entry);
        }
      }
      if (
        input.livePendingEntry
        && artifactRefsFromEntry(input.livePendingEntry).length > 0
      ) {
        tailArtifactEntries.push(input.livePendingEntry);
      }

      const candidateEntries =
        tailArtifactEntries.length === 0
          ? foldedArtifactEntries
          : foldedArtifactEntries.length === 0
            ? tailArtifactEntries
            : [...foldedArtifactEntries, ...tailArtifactEntries];

      if (sameEntries(lastCandidateEntries, candidateEntries)) {
        return lastRecords;
      }
      // Snapshot the array so future pushes into `foldedArtifactEntries` cannot
      // mutate `lastCandidateEntries` in place.
      lastCandidateEntries = [...candidateEntries];
      lastRecords = collectThreadArtifacts(candidateEntries);
      return lastRecords;
    },
  };
}
