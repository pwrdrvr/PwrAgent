import { ipcMain } from "electron";
import type { ThreadExecutionMode } from "@pwragent/shared/contracts/normalized-app-server";
import type { DesktopProviderModelDefaults } from "@pwragent/shared/contracts/settings";
import { lowerThreadExecutionMode } from "@pwragent/shared/thread-execution-mode";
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

/**
 * Target access levels when the operator chooses "Keep Auto" on the one-time
 * upgrade notice. Antigravity does not offer Auto, so it falls back to
 * Default Access; providers already configured lower (e.g. `default`) stay
 * at their lower setting.
 */
const KEEP_AUTO_TARGETS: ReadonlyArray<readonly [string, ThreadExecutionMode]> = [
  ["codex", "auto"],
  ["claude", "auto"],
  ["acp:grok", "auto"],
  ["acp:antigravity", "default"],
];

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
 * - `"keep-auto"` writes `auto` for Codex, Claude, and Grok and `default` for
 *   Antigravity (never widening any provider already configured at `default`),
 *   WITHOUT rewriting existing saved launchpads (projects saved at Default
 *   stay at Default).
 * - `"use-full-access-everywhere"` writes explicit `full-access` for all four
 *   providers and explicitly syncs all four providers across local launchpads
 *   even if some providers already had `full-access` in `config.toml`.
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
    if (choice === "keep-auto") {
      for (const [provider, targetMode] of KEEP_AUTO_TARGETS) {
        const existing = nextDefaults[provider];
        const executionMode = existing?.executionMode
          ? lowerThreadExecutionMode(existing.executionMode, targetMode)
          : targetMode;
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
        { skipProviderDefaultLaunchpadSync: true },
      );
    } else {
      const forcedPrevious: Record<string, DesktopProviderModelDefaults> = {
        ...currentDefaults,
      };
      for (const provider of FULL_ACCESS_PROVIDERS) {
        const existing = nextDefaults[provider];
        nextDefaults[provider] = {
          ...(existing ?? { reasoningEffortsByModel: {} }),
          executionMode: "full-access",
        };
        forcedPrevious[provider] = {
          ...(existing ?? { reasoningEffortsByModel: {} }),
          executionMode: "default",
        };
      }
      await getDesktopConfigStore().write(
        { models: { providerDefaults: nextDefaults } },
        ["models"],
        undefined,
        undefined,
        { skipProviderDefaultLaunchpadSync: true },
      );
      getDesktopOverlayStore().applyProviderModelDefaults(
        forcedPrevious,
        nextDefaults,
      );
    }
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
