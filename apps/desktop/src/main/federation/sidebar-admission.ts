import type { NavigationQueryPage } from "@pwragent/shared/contracts/navigation";

// Process-local provenance survives neither a legacy envelope nor an object
// spread. A revision acknowledgment inherits the original page's charge.
const admitted = new WeakMap<NavigationQueryPage, { bytes?: number }>();

export function recordSidebarAdmission(page: NavigationQueryPage, bytes?: number) {
  admitted.set(page, { bytes });
}

export function sidebarAdmission(page: NavigationQueryPage) {
  return admitted.get(page);
}
