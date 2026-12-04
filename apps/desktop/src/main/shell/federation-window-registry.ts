import type { WebContents } from "electron";
import type { FederationRemoteTarget } from "@pwragent/shared/contracts/federation";

/**
 * WebContents of windows created with a federationTarget. Remote windows
 * share the main-window shell, so local-only pushes and controls (open
 * Settings, replay onboarding, this instance's auto-updater) must never
 * land in or be invoked from them.
 */
const federationWindowWebContentsIds = new Set<number>();
const federationWindowTargetsByWebContentsId = new Map<
  number,
  FederationRemoteTarget
>();

export function registerFederationWindowWebContents(
  webContentsId: number,
  target: FederationRemoteTarget,
): () => void {
  federationWindowWebContentsIds.add(webContentsId);
  federationWindowTargetsByWebContentsId.set(webContentsId, target);
  return () => {
    federationWindowWebContentsIds.delete(webContentsId);
    federationWindowTargetsByWebContentsId.delete(webContentsId);
  };
}

export function isFederationWindowWebContents(
  webContents: WebContents | undefined,
): boolean {
  // Tolerate absent senders (unit-test harness events, destroyed frames):
  // an unidentifiable sender is treated as a normal local window.
  return webContents ? federationWindowWebContentsIds.has(webContents.id) : false;
}

/**
 * The remote instance a federation window fronts. Main-process IPC branches
 * (remote PTY routing) key off this instead of trusting anything the
 * renderer sends — the target was fixed when the window was created.
 */
export function federationWindowTargetForWebContents(
  webContents: WebContents | undefined,
): FederationRemoteTarget | undefined {
  return webContents
    ? federationWindowTargetsByWebContentsId.get(webContents.id)
    : undefined;
}
