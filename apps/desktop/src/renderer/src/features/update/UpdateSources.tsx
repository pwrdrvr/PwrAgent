import type { DesktopSettingsSnapshot } from "@pwragent/shared/contracts/settings";
import type { DesktopApi } from "../../lib/desktop-api";
import { AntigravityUpdateSource } from "./AntigravityUpdateSource";
import { CodexUpdateSource } from "./CodexUpdateSource";
import { GrokUpdateSource } from "./GrokUpdateSource";
import { UpdatesAnnouncer } from "./UpdatesTray";
import type { UpdatesStore } from "./updates-store";

/**
 * What the coding agents have to update, published to the Updates tray, and
 * the one place it is spoken. The app shell mounts these once, above the tray,
 * so hiding the sidebar loses no run, dismissal or announcement. PwrAgent's
 * own row comes from `AppUpdateBanner`.
 */
export function UpdateSources(props: {
  desktopApi?: DesktopApi;
  snapshot?: DesktopSettingsSnapshot;
  store: UpdatesStore;
  onOpenCodexSettings: () => void;
  onOpenGrokSettings: () => void;
  onOpenAntigravitySettings: () => void;
  onCheckManagedBuildUpdates: () => Promise<void>;
  onOpenAiCodexInstalled: () => Promise<void>;
}) {
  const { desktopApi, store } = props;
  return (
    <>
      <CodexUpdateSource
        desktopApi={desktopApi}
        snapshot={props.snapshot}
        store={store}
        onOpenSettings={props.onOpenCodexSettings}
        onCheckManagedBuildUpdates={props.onCheckManagedBuildUpdates}
        onOpenAiCodexInstalled={props.onOpenAiCodexInstalled}
      />
      <GrokUpdateSource
        desktopApi={desktopApi}
        store={store}
        onOpenSettings={props.onOpenGrokSettings}
      />
      <AntigravityUpdateSource
        desktopApi={desktopApi}
        store={store}
        onOpenSettings={props.onOpenAntigravitySettings}
      />
      <UpdatesAnnouncer store={store} />
    </>
  );
}
