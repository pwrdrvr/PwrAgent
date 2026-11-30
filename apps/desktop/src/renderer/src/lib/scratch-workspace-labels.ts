/**
 * Single source of truth for directory-less ("scratch") workspace naming
 * across the desktop renderer. Keeps breadcrumbs, project pickers, menus,
 * and sidebar actions aligned even when an owner or peer sends the legacy
 * "Workspaces" label on a `kind: "workspace"` summary.
 */
export const SCRATCH_WORKSPACE_LABEL = "Scratch";
export const SCRATCH_THREAD_PICKER_LABEL = "Scratch thread";
export const NEW_SCRATCH_THREAD_LABEL = "New scratch thread";

export function formatDirectoryDisplayLabel(
  directory: { kind?: string; label?: string } | undefined,
): string | undefined {
  if (!directory) {
    return undefined;
  }
  if (directory.kind === "workspace") {
    return SCRATCH_WORKSPACE_LABEL;
  }
  return directory.label;
}
