import { useState } from "react";
import type { BackendSummary } from "@pwragent/shared/contracts/backend";
import type { NavigationThreadSummary } from "@pwragent/shared/contracts/navigation";
import type { CodexEnvironmentActionRun } from "@pwragent/shared/contracts/normalized-app-server";
import type {
  DesktopApplicationDiscoveryCandidate,
  DesktopApplicationsSnapshot,
} from "@pwragent/shared/contracts/settings";
import { EditorIcon, ServerIcon, TerminalIcon } from "../../../icons";
import type { DesktopApi } from "../../../lib/desktop-api";
import type { NavigationDirectoryView } from "../../../lib/navigation-loaded-rows";
import { readRendererFederationTarget } from "../../../lib/federation-window";
import { ipcErrorMessage } from "../../../lib/open-path-failure";
import {
  getThreadWorkspace,
  isThreadWorkspaceHandoffEligible,
  isWorkspaceHandoffAvailable,
  listWorkspaceHandoffDirections,
  type WorkspaceHandoffAvailability,
} from "../../composer/thread-workspace";
import type { ThreadWorkspaceHandoffDirection } from "@pwragent/shared/contracts/normalized-app-server";
import type { HideRailTooltip, ShowRailTooltip } from "./context-rail-shared";
import { DetailsAgentSection } from "./DetailsAgentSection";
import { DetailsAutoFixButton, type DetailsAutoFixSettings } from "./DetailsAutoFixButton";
import { DetailsFoldersSection } from "./DetailsFoldersSection";
import type { OwnerWorkspaceDirectory } from "./thread-git-action-owner";
import { DetailsRowMenu, type DetailsRowMenuEntry } from "./DetailsRowMenu";
import { DetailsEnvironmentSection } from "./DetailsEnvironmentSection";
import { DetailsSection } from "./DetailsSection";

/**
 * What the Thread view needs from the thread's window that the rail does not
 * hold itself: where the thread runs, the operator's applications, the
 * integrated terminal, and the composer's handoff dialog.
 */
export type DetailsThreadControls = {
  /** The machine the thread runs on, as the operator names it. */
  machineLabel: string;
  /** Set for a thread another instance owns. */
  peer?: { status?: string };
  applications?: DesktopApplicationsSnapshot;
  integratedTerminal?: {
    open: boolean;
    running?: boolean;
    disabledReason?: string;
    onToggle: () => void;
  };
  /** Opens the composer's handoff dialog; absent where it cannot. */
  onRequestWorkspaceHandoff?: (direction: ThreadWorkspaceHandoffDirection) => void;
  /** What the composer's handoff dialog would open now. */
  workspaceHandoffAvailability?: WorkspaceHandoffAvailability;
  /** The composer is busy with something a handoff must wait for. */
  workspaceHandoffBlocked?: boolean;
  workspaceActionsBlocked?: boolean;
  onEditEnvironments?: (workspacePath: string) => void;
  /** An environment setup streaming for this thread, and what it sets up. */
  environmentSetup?: { environmentId?: string };
  /** The thread's configuration has not loaded, as the composer's read-only state. */
  configurationReadOnly?: boolean;
  autoFix?: DetailsAutoFixSettings;
  /** Tracked projects, offered by Attach folder before the disk picker. */
  directories?: readonly NavigationDirectoryView[];
  /** The owner's read of each of the thread's folders, whose branches a peer's thread switches between. */
  workspaceDirectories?: readonly OwnerWorkspaceDirectory[];
};

export type DetailsThreadViewProps = {
  thread: NavigationThreadSummary;
  backends: BackendSummary[];
  desktopApi?: DesktopApi;
  platform?: string;
  initialLoadDurationMs?: number;
  cost?: string;
  activeTurnId?: string;
  controls?: DetailsThreadControls;
  actionRuns: readonly CodexEnvironmentActionRun[];
  onStopEnvActionRun?: (run: CodexEnvironmentActionRun, mode: "stop" | "terminate") => void;
  onRefreshNavigation?: () => Promise<void>;
  onRestoreWorktree?: (
    thread: NavigationThreadSummary,
    snapshotRef: string,
    worktreePath: string,
  ) => Promise<void>;
  worktreeArchiveError?: string;
  onOpenToolOutputIncidentExplorer?: () => void;
  onShowChanges: () => void;
  onShowPullRequests: () => void;
  showTooltip: ShowRailTooltip;
  hideTooltip: HideRailTooltip;
  onPortaledInteractionChange?: (open: boolean) => void;
  /** Holds an unpinned rail open while a PR chip's card, outside it, is open. */
  onPrCardOpenChange?: (open: boolean) => void;
};

/**
 * Details › Thread: short sections of rows that each do something. Location
 * says where the thread runs and opens it there; Folders & git, Environment
 * and Agent follow. A section with nothing to show is left out.
 */
export function DetailsThreadView(props: DetailsThreadViewProps) {
  const { thread, controls } = props;
  const workspace = getThreadWorkspace(thread);
  const sourceBranch = thread.observedGitBranch ?? thread.gitBranch;
  const handoffDirections = controls?.onRequestWorkspaceHandoff
    && thread.workspaceHandoff?.available !== false
    ? listWorkspaceHandoffDirections(workspace).filter((direction) =>
      direction === "to-project" || isThreadWorkspaceHandoffEligible({ sourceBranch, threadWorkspace: workspace }))
    : [];
  const requestHandoff = controls?.onRequestWorkspaceHandoff;
  return (
    <>
      <DetailsLocationSection {...props} />
      <DetailsFoldersSection
        desktopApi={props.desktopApi}
        onRefreshNavigation={props.onRefreshNavigation}
        onRestoreWorktree={props.onRestoreWorktree}
        thread={thread}
        worktreeArchiveError={props.worktreeArchiveError}
        showTooltip={props.showTooltip}
        hideTooltip={props.hideTooltip}
        onShowChanges={props.onShowChanges}
        onShowPullRequests={props.onShowPullRequests}
        onPortaledInteractionChange={props.onPortaledInteractionChange}
        onPrCardOpenChange={props.onPrCardOpenChange}
        trackedDirectories={controls?.directories}
        ownerWorkspaceDirectories={controls?.workspaceDirectories}
        handoff={requestHandoff && handoffDirections.length > 0 ? {
          directions: handoffDirections,
          // The composer answers the request and has the last word: a
          // queued send or a submit in flight refuses it there.
          isDisabled: (direction) => Boolean(
            props.activeTurnId || controls?.workspaceHandoffBlocked || controls?.workspaceActionsBlocked,
          ) || !isWorkspaceHandoffAvailable(controls?.workspaceHandoffAvailability, direction),
          onRequest: requestHandoff,
        } : undefined}
        autoFix={controls?.autoFix ? (
          <DetailsAutoFixButton
            thread={thread}
            desktopApi={props.desktopApi}
            settings={controls.autoFix}
            onOpenChange={props.onPortaledInteractionChange}
          />
        ) : undefined}
      />
      <DetailsEnvironmentSection
        thread={thread}
        desktopApi={props.desktopApi}
        actionRuns={props.actionRuns}
        onStopEnvActionRun={props.onStopEnvActionRun}
        onRefreshNavigation={props.onRefreshNavigation}
        workspaceActionsBlocked={controls?.workspaceActionsBlocked}
        onEditEnvironments={controls?.onEditEnvironments}
        environmentSetup={controls?.environmentSetup}
        configurationReadOnly={controls?.configurationReadOnly}
      />
      <DetailsAgentSection
        thread={thread}
        backends={props.backends}
        platform={props.platform}
        desktopApi={props.desktopApi}
        initialLoadDurationMs={props.initialLoadDurationMs}
        cost={props.cost}
        onOpenToolOutputIncidentExplorer={props.onOpenToolOutputIncidentExplorer}
        onRefreshNavigation={props.onRefreshNavigation}
        onPortaledInteractionChange={props.onPortaledInteractionChange}
      />
    </>
  );
}

function pickApplication(
  candidates: readonly DesktopApplicationDiscoveryCandidate[] | undefined,
  preferredId: string | undefined,
): DesktopApplicationDiscoveryCandidate | undefined {
  return candidates?.find((application) => application.canOpenWorkspace && application.id === preferredId)
    ?? candidates?.find((application) => application.canOpenWorkspace);
}

function DetailsLocationSection(props: DetailsThreadViewProps) {
  const { thread, controls } = props;
  const [openError, setOpenError] = useState<string>();
  const workspacePath = controls?.workspaceActionsBlocked
    ? undefined
    : getThreadWorkspace(thread)?.sourcePath;
  const applications = controls?.applications;
  const editor = pickApplication(applications?.editors, applications?.preferredEditorId.value);
  const openApi = props.desktopApi?.openApplication;
  const canOpen = Boolean(workspacePath && openApi);
  const openableApplications = canOpen
    ? [...applications?.editors ?? [], ...applications?.terminals ?? []]
      .filter((application) => application.canOpenWorkspace)
    : [];
  const openWith = async (application: DesktopApplicationDiscoveryCandidate): Promise<void> => {
    if (!openApi || !workspacePath) return;
    setOpenError(undefined);
    const federationTarget = thread.federation?.ref.target ?? readRendererFederationTarget();
    try {
      await openApi({
        applicationId: application.id,
        ...(federationTarget ? { federationTarget } : {}),
        kind: application.kind,
        targetPath: workspacePath,
      });
    } catch (error) {
      setOpenError(ipcErrorMessage(error));
    }
  };
  const terminal = controls?.integratedTerminal;
  // A peer's thread shows only what works there.
  const showTerminal = terminal && !terminal.disabledReason;
  const peer = controls?.peer;
  if (!controls) return null;
  const otherApplications: DetailsRowMenuEntry[] = openableApplications
    .filter((application) => application !== editor)
    .map((application) => ({
      kind: "item",
      key: `${application.kind}:${application.id}`,
      label: `Open in ${application.name}`,
      onSelect: () => { void openWith(application); },
    }));
  return (
    <DetailsSection title="Location">
      <ul className="details-rows">
        <li className="details-row">
          <ServerIcon size={14} aria-hidden="true" className="details-row__icon" />
          <span className="details-row__text">
            <span className="details-row__title">{controls.machineLabel}</span>
          </span>
          <span className="details-row__meta">
            {peer ? `peer${peer.status ? ` · ${peer.status}` : ""}` : "this machine"}
          </span>
        </li>
        {canOpen && editor ? (
          <li className="details-row details-row--split">
            <button type="button" className="details-row__action" onClick={() => { void openWith(editor); }}>
              <EditorIcon size={14} aria-hidden="true" className="details-row__icon" />
              <span className="details-row__title">Open in {editor.name}</span>
            </button>
            <DetailsRowMenu
              label="Open in another application"
              trigger="chevron"
              entries={otherApplications}
              onOpenChange={props.onPortaledInteractionChange}
            />
          </li>
        ) : null}
        {showTerminal ? (
          <li className="details-row">
            <button
              type="button"
              className="details-row__action"
              aria-pressed={terminal.open}
              onClick={terminal.onToggle}
            >
              <TerminalIcon size={14} aria-hidden="true" className="details-row__icon" />
              <span className="details-row__title">
                {peer ? `Terminal on ${controls.machineLabel}` : "Terminal"}
              </span>
              <span className="details-row__meta">
                {terminal.open ? "open" : terminal.running ? "running" : ""}
              </span>
            </button>
          </li>
        ) : null}
      </ul>
      {openError ? <p className="context-empty context-empty--error" role="alert">{openError}</p> : null}
    </DetailsSection>
  );
}
