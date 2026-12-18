import { useMemo } from "react";
import type { NativeVoiceApi } from "../../../../shared/native-voice";
import type { DesktopApi } from "../../lib/desktop-api";
import { readRendererFederationTarget } from "../../lib/federation-window";
import type { SettingsSection } from "../settings/settings-nav";
import { useDirectorVoiceShortcut } from "./DirectorVoice";
import { directorVoiceSettingsOpener } from "./director-voice-settings";
import { isNativeVoiceApi } from "./NativeVoice";

export interface MainWindowDirectorVoice {
  /** The bridge Director voice runs on, or undefined where it is not offered. */
  api: (DesktopApi & NativeVoiceApi) | undefined;
  /** The panel's "Voice settings" action. */
  openSettings: () => void;
}

/**
 * Director voice in the main window: the bridge it runs on, its ⌘⇧Space
 * shortcut, and where its "Voice settings" action goes.
 */
export function useMainWindowDirectorVoice(
  desktopApi: DesktopApi | undefined,
  openSettingsSection: (section: SettingsSection, focus?: string) => void,
): MainWindowDirectorVoice {
  // Director voice and the focus it resolves "this thread" against are local
  // surfaces: a federation window fronts a peer's threads, not this machine.
  const api =
    !readRendererFederationTarget() && isNativeVoiceApi(desktopApi) && desktopApi.respondToNativeVoice
      ? desktopApi
      : undefined;
  useDirectorVoiceShortcut(api);
  const openSettings = useMemo(
    () => directorVoiceSettingsOpener(openSettingsSection),
    [openSettingsSection],
  );
  return { api, openSettings };
}
