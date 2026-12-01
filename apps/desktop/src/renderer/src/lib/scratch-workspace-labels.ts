import {
  formatDirectoryDisplayLabel,
  SCRATCH_WORKSPACE_LABEL,
} from "@pwragent/shared/directory-navigation";

/**
 * Single source of truth for directory-less ("scratch") workspace naming
 * across the desktop renderer. Re-exports the canonical shared label and
 * formatter so breadcrumbs, project pickers, menus, rails, and sidebar actions
 * stay aligned even when an older peer sends the legacy "Workspaces" label on
 * a `kind: "workspace"` summary.
 */
export { formatDirectoryDisplayLabel, SCRATCH_WORKSPACE_LABEL };
export const SCRATCH_THREAD_PICKER_LABEL = "Scratch thread";
export const NEW_SCRATCH_THREAD_LABEL = "New scratch thread";
