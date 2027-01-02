import { ipcMain } from "electron";
import type { DesktopProviderModelDefaults } from "@pwragent/shared/contracts/settings";
import {
  LAUNCHPAD_ACCESS_NOTICE_DISMISS_CHANNEL,
  LAUNCHPAD_ACCESS_NOTICE_READ_CHANNEL,
} from "../../../shared/ipc";
import {
  getDesktopConfigStore,
  getDesktopSettingsService,
} from "../../settings/desktop-settings-singleton";
import { getDesktopOverlayStore } from "../../storage/desktop-overlay-store";

export type LaunchpadAccessNoticeDismissChoice =
  | "keep-auto"
  | "use-full-access-everywhere";

export type LaunchpadAccessNoticeDismissRequest = {
  choice?: LaunchpadAccessNoticeDismissChoice;
};

const KEEP_AUTO_PROVIDERS = ["codex", "claude"] as const;
const FULL_ACCESS_PROVIDERS = [
  "codex",
  "claude",
  "acp:antigravity",
  "acp:grok",
] as const;

/**
 * Applies the operator's one-time notice decision atomically in the main
 * process:
 * - Reads current `providerDefaults` straight from config so saved provider
 *   models are never erased even if the renderer has not loaded settings yet.
 * - `"keep-auto"` writes explicit `auto` for Codex and Claude WITHOUT
 *   rewriting existing saved launchpads (projects saved at Default stay at
 *   Default).
 * - `"use-full-access-everywhere"` writes explicit `full-access` and applies
 *   it to all local launchpads.
 * - Dismisses the notice only after the config write succeeds.
 */
export async function handleDismissLaunchpadAccessNotice(
  request?: LaunchpadAccessNoticeDismissRequest,
): Promise<void> {
  const choice = request?.choice;
  if (choice === "keep-auto" || choice === "use-full-access-everywhere") {
    const currentDefaults =
      getDesktopSettingsService().readModelsConfig().providerDefaults ?? {};
    const nextDefaults: Record<string, DesktopProviderModelDefaults> = {
      ...currentDefaults,
    };
    const providers =
      choice === "keep-auto" ? KEEP_AUTO_PROVIDERS : FULL_ACCESS_PROVIDERS;
    const executionMode = choice === "keep-auto" ? "auto" : "full-access";
    for (const provider of providers) {
      const existing = nextDefaults[provider];
      nextDefaults[provider] = {
        ...(existing ?? { reasoningEffortsByModel: {} }),
        executionMode,
      };
    }
    await getDesktopConfigStore().write(
      { models: { providerDefaults: nextDefaults } },
      ["models"],
      undefined,
      undefined,
      choice === "keep-auto"
        ? { skipProviderDefaultLaunchpadSync: true }
        : undefined,
    );
  }
  getDesktopOverlayStore().dismissLaunchpadAutoAccessNotice();
}

/**
 * The one-time notice that new threads now start with Full Access while
 * saved projects keep their access level. The state DB holds it pending until
 * the operator closes or acts on it.
 */
export function registerLaunchpadAccessNoticeIpcHandlers(): void {
  ipcMain.removeHandler(LAUNCHPAD_ACCESS_NOTICE_READ_CHANNEL);
  ipcMain.handle(
    LAUNCHPAD_ACCESS_NOTICE_READ_CHANNEL,
    (): boolean => getDesktopOverlayStore().isLaunchpadAutoAccessNoticePending(),
  );
  ipcMain.removeHandler(LAUNCHPAD_ACCESS_NOTICE_DISMISS_CHANNEL);
  ipcMain.handle(
    LAUNCHPAD_ACCESS_NOTICE_DISMISS_CHANNEL,
    async (_event, request?: LaunchpadAccessNoticeDismissRequest): Promise<void> => {
      await handleDismissLaunchpadAccessNotice(request);
    },
  );
}

export function disposeLaunchpadAccessNoticeIpcHandlers(): void {
  ipcMain.removeHandler(LAUNCHPAD_ACCESS_NOTICE_READ_CHANNEL);
  ipcMain.removeHandler(LAUNCHPAD_ACCESS_NOTICE_DISMISS_CHANNEL);
}
