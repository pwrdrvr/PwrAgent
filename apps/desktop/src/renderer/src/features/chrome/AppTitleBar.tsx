import type { ReactElement, ReactNode } from "react";
import type { AutomationSchedulingStatus } from "@pwragent/shared/contracts/automations";
import { SearchIcon } from "../../icons";
import type { DesktopApi } from "../../lib/desktop-api";
import { paintsAppTitleBar } from "../../lib/window-chrome";
import { readRendererFederationTarget } from "../../lib/federation-window";
import { FederationRemoteBadge } from "./FederationRemoteBadge";
import type { FederationThreadTarget } from "./federation-thread-targets";
import { MessagingStatusBar } from "../messaging-status/MessagingStatusBar";
import { AppMenuBar } from "./AppMenuBar";
import { AutomationsButton } from "./AutomationsButton";
import { NewThreadButton, type RemoteProjectMenuActions } from "./NewThreadButton";
import { PanelToggleButtons } from "./PanelToggleButtons";
import { WindowControls } from "./WindowControls";
import { FederationStatusControl } from "../federation-activity/FederationStatusControl";
import type { StarMapToggleControls } from "../thread-detail/ThreadHeader";

export type AppTitleBarLayoutControls = {
  sidebarOpen: boolean;
  railOpen: boolean;
  onToggleSidebar: () => void;
  onToggleRail: () => void;
};

/**
 * The painted custom title bar (GitHub-Desktop style), on the two platforms
 * that hide the native one AND the menu bar that lived inside it. Consolidates
 * the chrome the native title bar would otherwise own into one frameless
 * strip:
 *
 *   [PwrAgent] File … Help  [automations][settings][new]  …drag…  [MSG]   — ▢ ✕
 *
 * Who draws the three buttons at the right differs, and that is the only
 * difference between the two:
 *
 * - **Windows** reserves a Window Controls Overlay at the far right and the OS
 *   paints min/max/close into it; this strip fills the rest of the line and
 *   `app.css` keeps `--win-caption-w` clear for them.
 * - **Linux** gets no overlay — a frameless window there has no window buttons
 *   at all — so `WindowControls` paints them as the strip's last child. They
 *   are real flex children, so nothing is reserved by padding.
 *
 * On both, the sidebar masthead (wordmark + action buttons) and the per-screen
 * MSG button are hidden (app.css), so these are their single home.
 *
 * Renders nothing on macOS — it keeps `hiddenInset`, the sidebar masthead, its
 * stoplights, and the system menu bar at the top of the screen.
 * `actions`/`desktopApi` are absent in the fatal/startup app states, where only
 * the wordmark + menu render.
 */
export function AppTitleBar(props: {
  desktopApi?: DesktopApi;
  onOpenMessagingActivity?: () => void;
  onOpenMessagingSettings?: () => void;
  layout?: AppTitleBarLayoutControls;
  /** Star Map toggle, left of the MSG chip. Absent in federation windows. */
  starMap?: StarMapToggleControls;
  actions?: {
    /** Director voice's mic, first in the actions. It subscribes to voice itself. */
    voiceControl?: ReactNode;
    /** The agent notices bell; it renders nothing while there is none. */
    notificationsControl?: ReactNode;
    /** The Updates button, while the sidebar that lists them is hidden. */
    updatesControl?: ReactNode;
    addingProjectDirectory?: boolean;
    automationsActive: boolean;
    automationsSchedulingStatus?: AutomationSchedulingStatus;
    threadSearchActive?: boolean;
    newThreadDirectoryLabel?: string;
    newThreadFederationTargets?: readonly FederationThreadTarget[];
    remoteProjectActions?: RemoteProjectMenuActions;
    settingsActive: boolean;
    creatingThread: boolean;
    onAddProjectDirectory?: () => void | Promise<void>;
    onToggleThreadSearch?: () => void;
    onOpenAutomations: () => void;
    onOpenSettings: () => void;
    onCreateThread: () => void | Promise<void>;
    onCreateThreadWithoutDirectory?: () => void | Promise<void>;
    onCreateThreadOnFederationTarget?: (
      instanceId: string,
    ) => void | Promise<void>;
  };
}): ReactElement | null {
  if (!paintsAppTitleBar()) return null;

  // Automations and Settings open LOCAL surfaces; hide them in a remote
  // federation window so the strip never implies remote settings.
  const isFederationWindow = Boolean(readRendererFederationTarget());
  const actions = props.actions;
  return (
    <div className="app-titlebar">
      <div className="app-titlebar__left">
        <p className="app-titlebar__brand">
          Pwr<span className="app-titlebar__brand-accent">Agent</span>
        </p>
        {/* While the sidebar is open its identity pill is the remote
            marker; once it's hidden this strip is the only home left.
            (Absent layout — fatal/startup states — keep the badge so the
            window is never unmarked.) */}
        {props.layout?.sidebarOpen ? null : <FederationRemoteBadge />}
        <AppMenuBar />
        {actions ? (
          <div className="app-titlebar__actions">
            {isFederationWindow ? null : actions.voiceControl}
            {/* Search leads, the same order the sidebar masthead uses. It is
                NOT local-only, so it renders in a federation window too — the
                sidebar masthead is hidden on these platforms, and this strip
                is its only home. */}
            {actions.onToggleThreadSearch ? (
              <button
                type="button"
                aria-label="Search threads"
                aria-pressed={actions.threadSearchActive}
                className={`sidebar__icon-button${actions.threadSearchActive ? " is-active" : ""}`}
                onClick={actions.onToggleThreadSearch}
              >
                <SearchIcon size={16} strokeWidth={1.5} aria-hidden="true" />
              </button>
            ) : null}
            {isFederationWindow ? null : actions.notificationsControl}
            {isFederationWindow ? null : actions.updatesControl}
            {isFederationWindow ? null : (
            <AutomationsButton
              active={actions.automationsActive}
              schedulingStatus={actions.automationsSchedulingStatus}
              onClick={actions.onOpenAutomations}
            />
            )}
            {isFederationWindow ? null : (
            <button
              type="button"
              aria-label="Open settings"
              aria-pressed={actions.settingsActive}
              className={`sidebar__icon-button${actions.settingsActive ? " is-active" : ""}`}
              onClick={actions.onOpenSettings}
            >
              <svg aria-hidden="true" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round"><path d="M12.22 2h-.44a2 2 0 0 0-2 2v.18a2 2 0 0 1-1 1.73l-.43.25a2 2 0 0 1-2 0l-.15-.08a2 2 0 0 0-2.73.73l-.22.38a2 2 0 0 0 .73 2.73l.15.1a2 2 0 0 1 1 1.72v.51a2 2 0 0 1-1 1.74l-.15.09a2 2 0 0 0-.73 2.73l.22.38a2 2 0 0 0 2.73.73l.15-.08a2 2 0 0 1 2 0l.43.25a2 2 0 0 1 1 1.73V20a2 2 0 0 0 2 2h.44a2 2 0 0 0 2-2v-.18a2 2 0 0 1 1-1.73l.43-.25a2 2 0 0 1 2 0l.15.08a2 2 0 0 0 2.73-.73l.22-.39a2 2 0 0 0-.73-2.73l-.15-.08a2 2 0 0 1-1-1.74v-.5a2 2 0 0 1 1-1.74l.15-.09a2 2 0 0 0 .73-2.73l-.22-.38a2 2 0 0 0-2.73-.73l-.15.08a2 2 0 0 1-2 0l-.43-.25a2 2 0 0 1-1-1.73V4a2 2 0 0 0-2-2z"/><circle cx="12" cy="12" r="3"/></svg>
            </button>
            )}
            <NewThreadButton
              addingProjectDirectory={actions.addingProjectDirectory}
              creatingThread={actions.creatingThread}
              directoryLabel={actions.newThreadDirectoryLabel}
              onAddProjectDirectory={actions.onAddProjectDirectory}
              onCreateThread={actions.onCreateThread}
              onCreateThreadWithoutDirectory={
                actions.onCreateThreadWithoutDirectory
              }
              onCreateThreadOnTarget={
                actions.onCreateThreadOnFederationTarget
              }
              remoteTargets={actions.newThreadFederationTargets}
              remoteProjectActions={actions.remoteProjectActions}
            />
          </div>
        ) : null}
      </div>
      <div className="app-titlebar__spacer" />
      {props.layout || props.desktopApi ? (
        <div className="app-titlebar__right">
          {props.layout ? (
            <PanelToggleButtons
              sidebarOpen={props.layout.sidebarOpen}
              railOpen={props.layout.railOpen}
              onToggleSidebar={props.layout.onToggleSidebar}
              onToggleRail={props.layout.onToggleRail}
            />
          ) : null}
          {props.starMap && !isFederationWindow ? (
            <FederationStatusControl desktopApi={props.desktopApi} onOpen={props.starMap.onOpen}
              onOpenSettings={props.starMap.onOpenFederationSettings} />
          ) : null}
          {props.desktopApi ? (
            <MessagingStatusBar
              desktopApi={props.desktopApi}
              onOpenActivity={props.onOpenMessagingActivity}
              onOpenSettings={props.onOpenMessagingSettings}
            />
          ) : null}
        </div>
      ) : null}
      {/* Linux only (renders null elsewhere). Last child, outside the
          conditional right cluster: the fatal and startup app states drop that
          cluster, and a window with no way to close itself is not a state to
          have. */}
      <WindowControls />
    </div>
  );
}
