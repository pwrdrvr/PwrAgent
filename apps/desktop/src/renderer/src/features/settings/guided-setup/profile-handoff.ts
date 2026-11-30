import type { DesktopApi } from "../../../lib/desktop-api";

export type ProfileHandoffApi = Pick<
  DesktopApi,
  | "activateGraduatedBootstrapProfile"
  | "openPwrAgentProfile"
  | "waitForProfileAlive"
  | "quitApp"
  | "shutdownMessagingRuntime"
>;

export type ProfileHandoffOutcome =
  | { kind: "unavailable" }
  | { kind: "open-failed"; error: unknown }
  /** The profile opened in its own window; this one stays. */
  | { kind: "opened" }
  /** Bootstrap only: the new window never reported ready, so the bootstrap
   *  window stays as the operator's fallback. */
  | { kind: "kept-bootstrap"; reason: "not-alive" | "alive-check-failed" }
  /** Bootstrap only: graduated in-process, or handed off to a ready replacement. */
  | { kind: "handed-off" }
  /** Bootstrap in dev without in-process graduation: a second instance can't
   *  attach to the Vite server, so the profile is ready for the next launch
   *  and this one quits. */
  | { kind: "dev-quit" };

/** How long a cross-process replacement has to publish its renderer-ready marker. */
export const PROFILE_ALIVE_TIMEOUT_MS = 10_000;

/**
 * Open a just-created profile, with the bootstrap graduation handoff first-run
 * setup uses.
 *
 * In bootstrap mode the current instance prefers in-process graduation: it
 * tears down `.bootstrap/`, starts the newly created profile in the same
 * Electron process, and reloads the window directly into it (zero process
 * relaunch, works in `pnpm dev` without killing Vite). If another live
 * instance already owns the profile, it focuses that instance and quits
 * bootstrap immediately. When in-process graduation is unavailable, it falls
 * back to spawning the target profile and waiting on its renderer-ready
 * heartbeat marker before quitting bootstrap.
 *
 * In an active profile, which is where Settings runs, the operator's own
 * window stays open and keeps its messaging adapters. A new profile has
 * its own secrets and no messaging yet, so nothing collides.
 */
export async function openCreatedProfile(params: {
  api: ProfileHandoffApi | undefined;
  profile: string;
  bootMode: "bootstrap" | "active-profile" | undefined;
  isDev: boolean;
  warn?: (message: string, detail?: unknown) => void;
}): Promise<ProfileHandoffOutcome> {
  const { api, profile } = params;
  const warn = params.warn
    ?? ((message: string, detail?: unknown) => console.warn(message, detail));
  let bootstrap = params.bootMode === "bootstrap";

  if (bootstrap && api?.activateGraduatedBootstrapProfile) {
    try {
      const activated = await api.activateGraduatedBootstrapProfile({ profile });
      if (activated.status === "activated") {
        return { kind: "handed-off" };
      }
      if (activated.status === "focused-existing") {
        if (api.quitApp) {
          try {
            await api.quitApp();
          } catch (caught) {
            warn("Guided setup: quitApp after focusing existing profile failed", caught);
          }
        }
        return { kind: "handed-off" };
      }
      if (activated.status === "not-bootstrap-mode") {
        // Main authoritatively reported this instance is already running an
        // active profile. Open the newly created profile in its own window
        // without shutting down messaging or quitting the active profile.
        bootstrap = false;
      }
    } catch (caught) {
      warn(`Guided setup: in-process graduation for "${profile}" failed`, caught);
      return { kind: "open-failed", error: caught };
    }
  }

  if (!api?.openPwrAgentProfile) return { kind: "unavailable" };

  if (bootstrap && api.shutdownMessagingRuntime) {
    try {
      await api.shutdownMessagingRuntime();
    } catch (caught) {
      warn(
        "Guided setup: shutdownMessagingRuntime failed before opening the new profile",
        caught,
      );
    }
  }

  if (bootstrap && params.isDev) {
    // A detached second Electron can't reach electron-vite's dev server, so
    // the new window would land on chrome-error://. The profile is already
    // the registry default; the next `pnpm dev` opens it.
    if (api.quitApp) {
      try {
        await api.quitApp();
      } catch (caught) {
        warn("Guided setup: quitApp after creating the profile (dev) failed", caught);
      }
    }
    return { kind: "dev-quit" };
  }

  try {
    await api.openPwrAgentProfile({ profile });
  } catch (caught) {
    warn(`Guided setup: could not open "${profile}"`, caught);
    return { kind: "open-failed", error: caught };
  }
  if (!bootstrap) return { kind: "opened" };

  if (api.waitForProfileAlive) {
    try {
      const result = await api.waitForProfileAlive({
        profile,
        timeoutMs: PROFILE_ALIVE_TIMEOUT_MS,
        waitForRendererReady: true,
      });
      if (!result.alive) {
        warn(
          `Guided setup: "${profile}" didn't report alive in time; keeping the bootstrap window open`,
        );
        return { kind: "kept-bootstrap", reason: "not-alive" };
      }
    } catch (caught) {
      warn("Guided setup: waitForProfileAlive failed; keeping the bootstrap window open", caught);
      return { kind: "kept-bootstrap", reason: "alive-check-failed" };
    }
  }

  if (api.quitApp) {
    try {
      await api.quitApp();
    } catch (caught) {
      warn("Guided setup: quitApp after the handoff failed", caught);
    }
  }
  return { kind: "handed-off" };
}
