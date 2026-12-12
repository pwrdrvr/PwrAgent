import { useState } from "react";
import {
  DESKTOP_TERMINAL_DOCK_DEFAULT,
  type DesktopSettingsSnapshot,
  type DesktopTerminalDock,
  type DesktopSettingsConfigPatch,
} from "@pwragent/shared/contracts/settings";
import { useEventCallback } from "../../lib/useEventCallback";
import { BOTTOM_TERMINAL_PLACEMENT, type TerminalPlacement } from "./terminal-dock";

/**
 * The window's side of the Terminal position setting: the stored dock,
 * where ThreadView last put the open thread's terminal (for the panel's grip
 * and dock button), and the dock button's way to change the setting.
 */
export function useThreadTerminalDockSetting(settings: {
  snapshot?: DesktopSettingsSnapshot;
  writeConfig: (patch: DesktopSettingsConfigPatch) => Promise<unknown>;
}) {
  const preference =
    settings.snapshot?.general.appearance.terminalDock?.value ?? DESKTOP_TERMINAL_DOCK_DEFAULT;
  const [placement, setPlacement] = useState<TerminalPlacement>(BOTTOM_TERMINAL_PLACEMENT);
  const change = useEventCallback((dock: DesktopTerminalDock) => {
    void settings.writeConfig({ general: { appearance: { terminalDock: dock } } });
  });
  return { preference, placement, setPlacement, change };
}
