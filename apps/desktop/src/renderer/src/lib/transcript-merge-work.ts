/**
 * Work done by `mergeTranscriptEntries` in this renderer process. Each merge
 * walks every live row once, so a settled live update costs work in
 * proportion to the live rows of the open thread. Budget tests read these
 * totals to keep that bound; nothing in the product reads them.
 */
export const transcriptMergeWork = {
  /** Calls to `mergeTranscriptEntries`. */
  merges: 0,
  /** Live (optimistic) rows those calls placed or replaced. */
  liveRowVisits: 0,
};

export function resetTranscriptMergeWork(): void {
  transcriptMergeWork.merges = 0;
  transcriptMergeWork.liveRowVisits = 0;
}
