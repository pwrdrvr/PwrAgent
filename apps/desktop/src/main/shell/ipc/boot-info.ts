import { app, ipcMain } from "electron";
import type {
  DesktopBootInfo,
  WaitForDesktopProfileAliveRequest,
  WaitForDesktopProfileAliveResponse,
} from "@pwragent/shared/contracts/settings";
import {
  APP_GET_BOOT_INFO_CHANNEL,
  APP_QUIT_CHANNEL,
  APP_WAIT_FOR_PROFILE_ALIVE_CHANNEL,
} from "../../../shared/ipc";
import { getMainLogger } from "../../log";
import { timeStartupProfileOperation } from "../../diagnostics/startup-profile-events";
import {
  findLiveProfileRuntimeMarkers,
  normalizeProfileName,
} from "../../profile";
import { buildBootInfo } from "../../profile-service";

export { buildBootInfo } from "../../profile-service";

const bootInfoLog = getMainLogger("pwragent:boot-info");

export function registerBootInfoIpcHandlers(options?: {
  requestQuit?: () => Promise<void> | void;
}): void {
  ipcMain.removeHandler(APP_GET_BOOT_INFO_CHANNEL);
  ipcMain.handle(
    APP_GET_BOOT_INFO_CHANNEL,
    async (): Promise<DesktopBootInfo> =>
      await timeStartupProfileOperation({
        type: "ipc-main:getBootInfo",
        operation: async () => buildBootInfo(),
      }),
  );

  // `quitApp` fires from the wizard's bootstrap-confirm "Quit
  // PwrAgent" button AND from the post-graduation flow (after
  // `openPwrAgentProfile` spawns the new profile's window and
  // `waitForProfileAlive` confirms it loaded). `app.quit()` fires
  // before-quit so app-state shutdown runs cleanly. The dev-mode
  // Vite-dev-server race that earlier motivated a no-op quit is
  // now sidestepped by `waitForProfileAlive`: the wizard doesn't
  // call quit until the new process has fully loaded its renderer,
  // by which point the dev server's lifecycle no longer matters.
  ipcMain.removeHandler(APP_QUIT_CHANNEL);
  ipcMain.handle(APP_QUIT_CHANNEL, async (): Promise<void> => {
    if (options?.requestQuit) {
      await options.requestQuit();
      return;
    }
    app.quit();
  });

  // Wait for another PwrAgent process to be alive on a given profile.
  // The spawned Electron writes a runtime-instance heartbeat marker
  // shortly after `initializeAppState` runs and stamps `rendererReadyAt`
  // once its main window becomes visible. Polling for `rendererReadyAt`
  // (when requested) removes the need for any blind post-heartbeat sleep.
  ipcMain.removeHandler(APP_WAIT_FOR_PROFILE_ALIVE_CHANNEL);
  ipcMain.handle(
    APP_WAIT_FOR_PROFILE_ALIVE_CHANNEL,
    async (
      _event,
      request: WaitForDesktopProfileAliveRequest,
    ): Promise<WaitForDesktopProfileAliveResponse> => {
      const profile = normalizeProfileName(request.profile);
      if (!profile) {
        throw new Error(
          `Profile name "${request.profile}" must contain at least one letter or number.`,
        );
      }
      const timeoutMs = request.timeoutMs ?? 10_000;
      const waitForRendererReady = request.waitForRendererReady === true;
      const legacyAliveGraceMs = 2_000;
      const pollIntervalMs = 50;
      const startedAt = Date.now();
      let firstAliveAt: number | undefined;
      while (Date.now() - startedAt < timeoutMs) {
        const markers = findLiveProfileRuntimeMarkers(profile);
        if (markers.length > 0) {
          const rendererReady = markers.some(
            (marker) => marker.rendererReadyAt !== undefined,
          );
          if (!waitForRendererReady || rendererReady) {
            return {
              profile,
              alive: true,
              rendererReady,
              waitedMs: Date.now() - startedAt,
            };
          }
          firstAliveAt ??= Date.now();
          if (Date.now() - firstAliveAt >= legacyAliveGraceMs) {
            return {
              profile,
              alive: true,
              rendererReady: false,
              waitedMs: Date.now() - startedAt,
            };
          }
        }
        await new Promise((resolve) => setTimeout(resolve, pollIntervalMs));
      }
      if (firstAliveAt !== undefined) {
        return {
          profile,
          alive: true,
          rendererReady: false,
          waitedMs: Date.now() - startedAt,
        };
      }
      bootInfoLog.warn("waitForProfileAlive timeout", { profile, timeoutMs });
      return {
        profile,
        alive: false,
        rendererReady: false,
        waitedMs: Date.now() - startedAt,
      };
    },
  );
}

export function disposeBootInfoIpcHandlers(): void {
  ipcMain.removeHandler(APP_GET_BOOT_INFO_CHANNEL);
  ipcMain.removeHandler(APP_QUIT_CHANNEL);
  ipcMain.removeHandler(APP_WAIT_FOR_PROFILE_ALIVE_CHANNEL);
}
