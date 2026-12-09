import { useCallback, useEffect, useState } from "react";
import { PROFILES_SETTINGS_CREATE_SUBSECTION } from "../../../../../shared/settings-routes";
import type { DesktopApi } from "../../../lib/desktop-api";
import { readRendererFederationTarget } from "../../../lib/federation-window";
import type { SettingsSection } from "../SettingsScreen";
import type { GuidedSetupRequest } from "./GuidedSetupLauncher";

export type PendingSettingsGuidedSetup = {
  id: number;
  request: GuidedSetupRequest;
};

/**
 * Handles main-process Settings open pushes (`PwrAgent → Settings…`) and
 * `pwragent://pair?host=...&code=...` deep links on local main windows.
 * Deep links open Settings -> Federation with the Join pairing dialog prefilled
 * (never auto-submitting without user confirmation).
 */
export function useFederationPairingDeepLink(
  desktopApi: DesktopApi | undefined,
  closeThreadJump: () => void,
  openSettingsSection: (section?: SettingsSection, subsection?: string) => void,
  setProfileCreateRequested: (requested: boolean) => void,
  isSettingsSection: (section: string | undefined) => section is SettingsSection,
): {
  pendingGuidedSetup: PendingSettingsGuidedSetup | undefined;
  clearPendingGuidedSetup: () => void;
} {
  const [pendingGuidedSetup, setPendingGuidedSetup] = useState<
    PendingSettingsGuidedSetup | undefined
  >(undefined);
  const clearPendingGuidedSetup = useCallback(() => {
    setPendingGuidedSetup(undefined);
  }, []);

  useEffect(() => {
    // Subscribe to the PwrAgent → Settings… menu push. The Settings
    // overlay is in-renderer (not a separate BrowserWindow), so the
    // main process sends a fire-and-forget message instead of opening
    // a window directly. Mirrors what the sidebar's gear-icon button
    // does inline.
    if (!desktopApi?.onOpenSettingsRequested) {
      return;
    }
    return desktopApi.onOpenSettingsRequested((section, subsection) => {
      if (
        section === "profiles"
        && subsection === PROFILES_SETTINGS_CREATE_SUBSECTION
      ) {
        openSettingsSection("profiles");
        setProfileCreateRequested(true);
        return;
      }
      openSettingsSection(
        isSettingsSection(section) ? section : undefined,
        subsection,
      );
    });
  }, [desktopApi, isSettingsSection, openSettingsSection, setProfileCreateRequested]);

  useEffect(() => {
    if (readRendererFederationTarget()) {
      return;
    }
    const openPrefilledJoin = (payload: { host: string; code: string }) => {
      closeThreadJump();
      openSettingsSection("federation");
      setPendingGuidedSetup({
        id: Date.now() + Math.random(),
        request: {
          flow: "federation-pair-join",
          prefill: payload,
        },
      });
    };
    const unsubscribe = desktopApi?.onFederationPairingDeepLink?.(openPrefilledJoin);
    void desktopApi
      ?.consumeFederationPairingDeepLink?.()
      .then((res) => {
        if (res?.payload) {
          openPrefilledJoin(res.payload);
        }
      })
      .catch(() => undefined);
    return unsubscribe;
  }, [closeThreadJump, desktopApi, openSettingsSection]);

  return { pendingGuidedSetup, clearPendingGuidedSetup };
}
