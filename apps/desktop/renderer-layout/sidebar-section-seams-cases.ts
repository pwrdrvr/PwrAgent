/**
 * One project per case, each in its own sidebar lane, so a spec can measure
 * every seam in the project's list against the seam above a first row and the
 * gap between two rows. Pins come first, the first `kept` of them kept at top;
 * the last threads are settled or snoozed. `selected` names the section whose
 * first thread is the selected one.
 */
type SeamSpec = {
  pins: number;
  kept: number;
  unpinned: number;
  settled: number;
  snoozed: number;
  folded: boolean;
  settledOpen: boolean;
  selected: "none" | "unpinned";
};

const base: SeamSpec = {
  pins: 0, kept: 0, unpinned: 3, settled: 0, snoozed: 0, folded: false, settledOpen: false, selected: "none",
};

export const SEAM_CASES = {
  pinsOpenSettled: { ...base, pins: 2, settled: 1 },
  pinsFolded: { ...base, pins: 2, folded: true, settled: 1 },
  noPinsFolded: { ...base, folded: true },
  noPinsFoldedSettled: { ...base, folded: true, settled: 1 },
  noPinsOpenSettledSnoozed: { ...base, settled: 1, snoozed: 1 },
  // Shrunk by the local layout search. The zero-height pin drop boundary
  // cancelled the list gap on both sides, so the row after it touched the one
  // before it: a kept pin and the next pin, and the last pin and a selected
  // row kept above a folded Unpinned (which then sat 6px over the divider).
  keptPins: { ...base, pins: 2, kept: 1, unpinned: 1 },
  selectedAboveFold: { ...base, pins: 1, unpinned: 2, folded: true, selected: "unpinned" },
  // A project whose threads are all settled or snoozed draws that divider
  // first; its 2px top margin put it 6px under the header.
  onlySettled: { ...base, unpinned: 0, settled: 2, settledOpen: true },
  onlySnoozed: { ...base, unpinned: 0, snoozed: 1 },
} satisfies Record<string, SeamSpec>;
export type SeamCase = keyof typeof SEAM_CASES;
