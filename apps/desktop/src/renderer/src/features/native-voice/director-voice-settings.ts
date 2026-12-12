import { DIRECTOR_VOICE_SETTINGS_ROUTE } from "@pwragent/shared/factory-settings-return";
import type { DesktopApi } from "../../lib/desktop-api";
import type { SettingsSection } from "../settings/settings-nav";

/**
 * The Director voice panel's "Voice settings" action in the main window:
 * AI Providers → Codex, where the sign-in and runtime voice depends on live.
 */
export function directorVoiceSettingsOpener(
  openSettingsSection: (section: SettingsSection, focus?: string) => void,
): () => void {
  const { section, subsection } = DIRECTOR_VOICE_SETTINGS_ROUTE;
  return () => openSettingsSection(section, subsection);
}

/**
 * The same action from the Factory window, which has no Settings of its own:
 * main opens that section in the main window. Undefined when this window's
 * bridge cannot ask, so the panel offers only Retry.
 */
export function factoryDirectorVoiceSettingsOpener(
  api: Pick<DesktopApi, "openFactoryTrackerSettings"> | null | undefined,
): (() => void) | undefined {
  const open = api?.openFactoryTrackerSettings;
  if (!open) return undefined;
  return () => {
    // Main rejects only a sender that is not the Factory window, and this
    // window has no notice surface outside a project view; nothing to show.
    void open({ destination: "director-voice" }).catch(() => undefined);
  };
}
