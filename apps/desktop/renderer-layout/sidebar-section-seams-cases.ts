/**
 * One project per case, each in its own sidebar lane, so a spec can measure
 * the seam above every section divider against the seam above a first row.
 */
export const SEAM_CASES = {
  pinsOpenSettled: { pins: 2, folded: false, settled: 1, snoozed: 0 },
  pinsFolded: { pins: 2, folded: true, settled: 1, snoozed: 0 },
  noPinsFolded: { pins: 0, folded: true, settled: 0, snoozed: 0 },
  noPinsFoldedSettled: { pins: 0, folded: true, settled: 1, snoozed: 0 },
  noPinsOpenSettledSnoozed: { pins: 0, folded: false, settled: 1, snoozed: 1 },
} as const;
export type SeamCase = keyof typeof SEAM_CASES;
