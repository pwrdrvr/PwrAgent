import type { WaitForDesktopProfileAliveResponse } from "@pwragent/shared/contracts/settings";

/** The parts of a live profile runtime marker the wait reads. */
export type ProfileAliveMarker = {
  rendererReadyAt?: number;
  recordsRendererReady?: boolean;
};

export type ProfileAliveWaitDeps = {
  readMarkers: () => readonly ProfileAliveMarker[];
  now: () => number;
  sleep: (ms: number) => Promise<void>;
};

export const DEFAULT_PROFILE_ALIVE_TIMEOUT_MS = 10_000;
/**
 * How long to wait for `rendererReadyAt` from a marker whose writer never
 * declared it would stamp one (the headless Outpost, or a build that predates
 * the stamp). Only those markers end the wait early.
 */
export const LEGACY_RENDERER_READY_GRACE_MS = 2_000;
export const PROFILE_ALIVE_POLL_INTERVAL_MS = 50;

export async function waitForProfileAlive(
  request: { profile: string; timeoutMs?: number; waitForRendererReady?: boolean },
  deps: ProfileAliveWaitDeps,
): Promise<WaitForDesktopProfileAliveResponse> {
  const { profile } = request;
  const timeoutMs = request.timeoutMs ?? DEFAULT_PROFILE_ALIVE_TIMEOUT_MS;
  const waitForRendererReady = request.waitForRendererReady === true;
  const startedAt = deps.now();
  // Whether the last read found a live marker. A replacement that exits
  // mid-wait drops its marker, so an earlier sighting does not make it alive.
  let liveAtLastRead = false;
  // When only markers that never stamp readiness have been live.
  let legacyOnlySince: number | undefined;
  while (deps.now() - startedAt < timeoutMs) {
    const markers = deps.readMarkers();
    liveAtLastRead = markers.length > 0;
    if (markers.length > 0) {
      const rendererReady = markers.some(
        (marker) => marker.rendererReadyAt !== undefined,
      );
      if (!waitForRendererReady || rendererReady) {
        return {
          profile,
          alive: true,
          rendererReady,
          waitedMs: deps.now() - startedAt,
        };
      }
      // A marker that will stamp readiness holds the wait to the caller's
      // timeout: a loaded machine can take well past the grace to show it.
      if (markers.some((marker) => marker.recordsRendererReady === true)) {
        legacyOnlySince = undefined;
      } else {
        legacyOnlySince ??= deps.now();
        if (deps.now() - legacyOnlySince >= LEGACY_RENDERER_READY_GRACE_MS) {
          return {
            profile,
            alive: true,
            rendererReady: false,
            waitedMs: deps.now() - startedAt,
          };
        }
      }
    }
    await deps.sleep(PROFILE_ALIVE_POLL_INTERVAL_MS);
  }
  return {
    profile,
    alive: liveAtLastRead,
    rendererReady: false,
    waitedMs: deps.now() - startedAt,
  };
}
