/**
 * Rows read in this renderer process while carrying a live sleep outcome onto
 * a history read. Each pass reads each row at most once, so the total grows
 * linearly with the history, and a non-Codex read costs nothing. Budget tests
 * read this total to keep that bound; nothing in the product reads it.
 */
export const liveSleepOutcomeWork = {
  /** Transcript rows visited by `preserveLiveSleepOutcomes`. */
  rowReads: 0,
};

export function resetLiveSleepOutcomeWork(): void {
  liveSleepOutcomeWork.rowReads = 0;
}
