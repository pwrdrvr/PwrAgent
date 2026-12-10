/**
 * Work done by `mergeTranscriptEntries` in this renderer process. A merge
 * reads each row of the read and each live row a bounded number of times, so
 * a settled live update costs work in proportion to the open thread's rows.
 * Budget tests read these totals to keep that bound; nothing in the product
 * reads them.
 */
export const transcriptMergeWork = {
  /** Calls to `mergeTranscriptEntries`. */
  merges: 0,
  /** Live (optimistic) rows those calls placed or replaced. */
  liveRowVisits: 0,
  /** Rows of the read and of the merged list that filters, index builds and placement scans read. */
  rowReads: 0,
};

export function resetTranscriptMergeWork(): void {
  transcriptMergeWork.merges = 0;
  transcriptMergeWork.liveRowVisits = 0;
  transcriptMergeWork.rowReads = 0;
}
