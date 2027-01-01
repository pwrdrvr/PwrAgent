export const DEFAULT_INITIAL_THREAD_HISTORY_TURN_LIMIT = 5;
export const DEFAULT_RENDERED_TRANSCRIPT_ENTRY_LIMIT = 40;
export const THREAD_HISTORY_PAGE_LIMIT = 50;
/**
 * Items per older page of a remote window. The owner counts each tool call as
 * an item, so a page needs more of them than a local one to reach past a turn.
 */
export const REMOTE_THREAD_HISTORY_PAGE_LIMIT = 128;

export function threadHistoryPageLimit(pagination?: { window?: object }): number {
  return pagination?.window ? REMOTE_THREAD_HISTORY_PAGE_LIMIT : THREAD_HISTORY_PAGE_LIMIT;
}
