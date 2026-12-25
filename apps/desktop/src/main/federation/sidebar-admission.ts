import type { NavigationQueryPage } from "@pwragent/shared/contracts/navigation";

// Process-local provenance survives neither a legacy envelope nor an object
// spread. A revision acknowledgment inherits the original page's charge.
type LensCharge = { limit?: number; header: number; rows: number[]; current?: () => boolean };
const admitted = new WeakMap<NavigationQueryPage, { bytes?: number; lens?: LensCharge }>();

export function recordSidebarAdmission(page: NavigationQueryPage, bytes?: number, lens?: LensCharge) {
  admitted.set(page, { bytes, lens });
}

export function sidebarAdmission(page: NavigationQueryPage) {
  return admitted.get(page);
}
