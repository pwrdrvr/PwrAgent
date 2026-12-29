import type { ReactElement, ReactNode } from "react";
import type { AutomationSchedulingStatus } from "@pwragent/shared/contracts/automations";
import { SearchIcon, SettingsIcon } from "../../icons";
import { AutomationsButton } from "./AutomationsButton";
import { readRendererFederationTarget } from "../../lib/federation-window";
import type { FederationThreadTarget } from "./federation-thread-targets";
import { NewThreadButton, type RemoteProjectMenuActions } from "./NewThreadButton";

/**
 * The window-level action buttons (Search / Automations / Settings / New
 * Thread) that live in the sidebar masthead. Extracted so they can also
 * render in the thread header when the sidebar is hidden — the buttons
 * otherwise vanish with the sidebar. Reuses the `.sidebar__icon-button`
 * styling so every placement reads identically.
 */
export type MastheadActionsProps = {
  /** Director voice's mic, first in the actions. It subscribes to voice itself. */
  voiceControl?: ReactNode;
  /** The agent notices bell; it renders nothing while there is none. */
  notificationsControl?: ReactNode;
  /** The Updates button, while the sidebar that lists them is hidden. */
  updatesControl?: ReactNode;
  addingProjectDirectory?: boolean;
  automationsActive?: boolean;
  /** Shown paused when another instance on the profile runs automations. */
  automationsSchedulingStatus?: AutomationSchedulingStatus;
  settingsActive?: boolean;
  threadSearchActive?: boolean;
  creatingThread?: boolean;
  /** Directory the default New Thread action resolves to (flyout label). */
  newThreadDirectoryLabel?: string;
  newThreadFederationTargets?: readonly FederationThreadTarget[];
  remoteProjectActions?: RemoteProjectMenuActions;
  onAddProjectDirectory?: () => void | Promise<void>;
  onOpenAutomations?: () => void;
  onOpenSettings?: () => void;
  onToggleThreadSearch?: () => void;
  onCreateThread?: () => void | Promise<void>;
  onCreateThreadWithoutDirectory?: () => void | Promise<void>;
  onCreateThreadOnFederationTarget?: (
    instanceId: string,
  ) => void | Promise<void>;
};

export function MastheadActions(props: MastheadActionsProps): ReactElement {
  // Automations and Settings open LOCAL surfaces. The sidebar masthead
  // already hides them in a remote federation window; this relocated
  // copy (shown when the sidebar is hidden) must hide them too, or
  // collapsing the sidebar resurfaces local Settings in a window
  // branded as another instance.
  const isFederationWindow = Boolean(readRendererFederationTarget());
  return (
    <div className="masthead-actions">
      {isFederationWindow ? null : props.voiceControl}
      {props.onToggleThreadSearch ? (
        <button
          type="button"
          aria-label="Search threads"
          aria-pressed={props.threadSearchActive}
          className={`sidebar__icon-button${props.threadSearchActive ? " is-active" : ""}`}
          onClick={props.onToggleThreadSearch}
        >
          <SearchIcon size={16} strokeWidth={1.5} aria-hidden="true" />
        </button>
      ) : null}
      {isFederationWindow ? null : props.notificationsControl}
      {isFederationWindow ? null : props.updatesControl}
      {isFederationWindow ? null : (
        <AutomationsButton
          active={props.automationsActive}
          schedulingStatus={props.automationsSchedulingStatus}
          onClick={props.onOpenAutomations}
        />
      )}
      {isFederationWindow ? null : (
        <button
          type="button"
          aria-label="Open settings"
          aria-pressed={props.settingsActive}
          className={`sidebar__icon-button${props.settingsActive ? " is-active" : ""}`}
          onClick={props.onOpenSettings}
        >
          <SettingsIcon size={16} strokeWidth={1.5} aria-hidden="true" />
        </button>
      )}
      <NewThreadButton
        addingProjectDirectory={props.addingProjectDirectory}
        creatingThread={props.creatingThread}
        directoryLabel={props.newThreadDirectoryLabel}
        onAddProjectDirectory={props.onAddProjectDirectory}
        onCreateThread={() => props.onCreateThread?.()}
        onCreateThreadWithoutDirectory={props.onCreateThreadWithoutDirectory}
        onCreateThreadOnTarget={props.onCreateThreadOnFederationTarget}
        remoteTargets={props.newThreadFederationTargets}
        remoteProjectActions={props.remoteProjectActions}
      />
    </div>
  );
}
