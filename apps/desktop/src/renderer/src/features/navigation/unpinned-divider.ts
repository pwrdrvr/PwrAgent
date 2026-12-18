import type { NavigationDirectoryView as NavigationDirectorySummary } from "../../lib/navigation-loaded-rows";

export interface UnpinnedDividerInput {
  kind: NavigationDirectorySummary["kind"];
  /** Unpinned rows exist, or a starting thread is landing among them. */
  hasUnpinnedRows: boolean;
  pinnedRootCount: number;
  /** The project's saved Unpinned fold, as its owner reports it. */
  collapsed: boolean | undefined;
  /** This list opened the section from its own divider. */
  reopenedFromDivider: boolean;
}

/**
 * Whether a project draws its Unpinned divider.
 *
 * The divider costs a row, so it appears only when it separates the
 * unpinned rows from pins or is the only way back to them: the project has
 * pins, or Unpinned is folded. Without pins the unpinned rows are the whole
 * list and sit under the project header, as in the Settle and Snooze
 * review; a Snoozed or Settled section below them draws its own divider and
 * needs no label above the rows. A saved open fold is not a reason either.
 * It outlives the pins that made the divider useful, and it rides to remote
 * viewers with the owner's summary.
 *
 * Opening the section from its divider keeps that divider for the life of
 * the list, so focus and scroll stay on it; a row that vanished under the
 * pointer would move every row below it. The **No linked directory** bucket
 * cannot save a fold, so it never draws one.
 */
export function shouldShowUnpinnedDivider(input: UnpinnedDividerInput): boolean {
  if (input.kind === "unlinked" || !input.hasUnpinnedRows) return false;
  return input.pinnedRootCount > 0
    || input.collapsed === true
    || input.reopenedFromDivider;
}
