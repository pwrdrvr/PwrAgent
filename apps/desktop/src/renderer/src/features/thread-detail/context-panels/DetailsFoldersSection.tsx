import { memo, useId, useMemo, useState, type ReactNode } from "react";
import { findPrimaryThreadLinkedDirectory } from "@pwragent/shared/navigation-state";
import { resolveLandedPullRequest } from "@pwragent/shared/landed-pull-request";
import {
  isNavigationThreadRunning,
  pullRequestMatchesRepositoryKey,
  type NavigationThreadSummary,
  type PrSummary,
} from "@pwragent/shared/contracts/navigation";
import type {
  ThreadWorkspaceHandoffDirection,
  WorktreeSnapshotSummary,
} from "@pwragent/shared/contracts/normalized-app-server";
import {
  BranchIcon,
  ChevronDownIcon,
  CommitIcon,
  EditsIcon,
  FolderIcon,
  FolderPlusIcon,
  WorktreeIcon,
} from "../../../icons";
import type { DesktopApi } from "../../../lib/desktop-api";
import { copyText } from "../../../lib/copy-text";
import type { NavigationDirectoryView } from "../../../lib/navigation-loaded-rows";
import { createRepoPrefixMatcher } from "../../pr-status/thread-pr-repository";
import { indexStackMemberships } from "../../stacks/stack-pr-data";
import { ThreadRowPrChip } from "../../navigation/ThreadRowPrChips";
import { BranchPicker, buildLocalBranchPickerOptions } from "../../composer/BranchPicker";
import { REMOTE_NATIVE_PICKER_TOOLTIP } from "../../composer/native-picker-boundary";
import { ProjectPicker } from "../../composer/ProjectPicker";
import {
  formatWorkspaceHandoffDirection,
  primaryWorkspacePullRequests,
} from "../../composer/thread-workspace";
import {
  CopyValueButton,
  TooltipValue,
  formatTimestamp,
  handleCopyPath,
  pathBaseName,
  type HideRailTooltip,
  type ShowRailTooltip,
} from "./context-rail-shared";
import { DetailsRowMenu, type DetailsRowMenuEntry } from "./DetailsRowMenu";
import { openExternalUrl } from "../../../lib/open-external-url";
import { useWorktreeStorageSession, WorktreeStorageDialog } from "../WorktreeStorageDialog";
import { CommitPushDialog, type CommitPushApi } from "./CommitPushDialog";
import { isFederationViewerWindow } from "../../../lib/federation-window";
import {
  normalizeLinkedProjectPath,
  resolveBranchPickerGitStatus,
  resolveThreadGitActionTarget,
  type OwnerWorkspaceDirectory,
} from "./thread-git-action-owner";

type LinkedDirectory = NavigationThreadSummary["linkedDirectories"][number];
type GitNote = { tone: "error" | "status"; text: string };

export type DetailsFoldersHandoff = {
  directions: readonly ThreadWorkspaceHandoffDirection[];
  /** True while a handoff cannot run: a turn is running, say. */
  isDisabled: (direction: ThreadWorkspaceHandoffDirection) => boolean;
  onRequest: (direction: ThreadWorkspaceHandoffDirection) => void;
};

type DetailsFoldersSectionProps = {
  desktopApi?: Pick<
    DesktopApi,
    | "attachDirectoryToThread"
    | "commitAndPushThread"
    | "detachDirectoryFromThread"
    | "draftThreadCommitMessage"
    | "onSettingsRuntimeChanged"
    | "pickDirectoryFromDisk"
    | "readThreadCommitPushPlan"
    | "readWorktreeReflinkCapabilities"
    | "refreshThreadGitWorkingState"
    | "runWorktreeReflink"
    | "switchThreadBranch"
  >;
  onRefreshNavigation?: () => Promise<void>;
  onRestoreWorktree?: (
    thread: NavigationThreadSummary,
    snapshotRef: string,
    worktreePath: string,
  ) => Promise<void>;
  thread: NavigationThreadSummary;
  worktreeArchiveError?: string;
  showTooltip: ShowRailTooltip;
  hideTooltip: HideRailTooltip;
  /** The primary folder's handoffs, from the composer's Worktree menu. */
  handoff?: DetailsFoldersHandoff;
  /** Opens the Changes segment. */
  onShowChanges?: () => void;
  /** Opens the PRs segment. */
  onShowPullRequests?: () => void;
  /** The primary folder's Auto-fix control, beside its PR. */
  autoFix?: ReactNode;
  onPortaledInteractionChange?: (open: boolean) => void;
  /** Holds an unpinned rail open while a PR chip's card, outside it, is open. */
  onPrCardOpenChange?: (open: boolean) => void;
  /** Tracked projects, which Attach folder offers before the disk picker. */
  trackedDirectories?: readonly NavigationDirectoryView[];
  /** The owner's read of each of the thread's folders, from its selected detail. */
  ownerWorkspaceDirectories?: readonly OwnerWorkspaceDirectory[];
};

/**
 * Details › Thread › Folders & git. The primary folder leads, with the git
 * rows for whichever folder is selected: its branch, its changes, its PRs.
 * Attached folders sit below a rule, and choosing one points the git rows at
 * it. Each folder's ⋯ holds what used to be spread over the composer's
 * Worktree menu and the Linked projects tab: handoffs, Share storage,
 * snapshots, Copy path and Detach.
 */
export const DetailsFoldersSection = memo(function DetailsFoldersSection(props: DetailsFoldersSectionProps) {
  const headingId = useId();
  const [attachError, setAttachError] = useState<string>();
  const [attaching, setAttaching] = useState(false);
  const [detachError, setDetachError] = useState<string>();
  const [detachingDirectoryId, setDetachingDirectoryId] = useState<string>();
  // Kept by identity: the rail renders on every streamed delta, and a fresh
  // list would refilter every tracked project for Attach folder each time.
  const directories = useMemo(
    () => dedupeLinkedProjectDirectories(props.thread.linkedDirectories),
    [props.thread.linkedDirectories],
  );
  const resolvedPrimary = findPrimaryThreadLinkedDirectory(directories, props.thread.projectKey);
  // Drawn first even when the thread's cwd names none of its folders.
  const primaryDirectory = resolvedPrimary ?? directories[0];
  const attachedDirectories = directories.filter((directory) => directory !== primaryDirectory);
  const canAttachDirectory = Boolean(
    props.desktopApi?.pickDirectoryFromDisk && props.desktopApi.attachDirectoryToThread,
  );
  const nativePickingDisabled = Boolean(props.thread.federation?.ref.target);
  // This section outlives a thread switch, so per-thread choices name their thread.
  const threadKey = `${props.thread.source}\0${props.thread.id}`;
  const [storageFor, setStorageFor] = useState<{ thread: string; directory: string }>();
  // Forgotten on the way out, so coming back to the thread does not reopen it.
  if (storageFor && storageFor.thread !== threadKey) setStorageFor(undefined);
  const [gitTargetFor, setGitTargetFor] = useState<{ thread: string; directory: string }>();
  const gitTarget = gitTargetFor?.thread === threadKey
    ? directories.find((directory) => directory.id === gitTargetFor.directory) ?? primaryDirectory
    : primaryDirectory;
  // Git shares a linked worktree with its source checkout, on this machine.
  // One worktree stands in for the probe: the answer describes the selected
  // Git, not the directory, and the action is offered only once Git's own
  // help has listed the command.
  const storageApi = props.desktopApi?.readWorktreeReflinkCapabilities
    && props.desktopApi.runWorktreeReflink
    && !props.thread.federation?.ref.target
    ? props.desktopApi
    : undefined;
  const probeWorktree = storageApi
    ? directories.find((directory) => directory.kind === "worktree")
    : undefined;
  const probePath = probeWorktree ? probeWorktree.worktreePath ?? probeWorktree.path : undefined;
  const probeTarget = useMemo(
    () => (probePath
      ? { backend: props.thread.source, threadId: props.thread.id, worktreePath: probePath }
      : undefined),
    [probePath, props.thread.id, props.thread.source],
  );
  const storage = useWorktreeStorageSession(storageApi, probeTarget);
  const canShareStorage = storage.state.runtime?.capabilities.reflink === true;
  const storageDirectory = storageApi && canShareStorage
    && storageFor?.thread === threadKey
    ? directories.find((directory) => directory.id === storageFor.directory && directory.kind === "worktree")
    : undefined;
  const restorableSnapshots = (props.thread.worktreeSnapshots ?? []).filter(isRestorableSnapshot);

  // The projects Attach folder offers: tracked ones this thread has not linked.
  const attachableDirectories = useMemo(
    () => listAttachableDirectories(props.trackedDirectories ?? [], directories),
    [directories, props.trackedDirectories],
  );
  // `path` names a tracked project; without it the operator picks from disk.
  const attachDirectory = async (path?: string): Promise<void> => {
    if (nativePickingDisabled) {
      return;
    }
    if (!props.desktopApi?.pickDirectoryFromDisk || !props.desktopApi.attachDirectoryToThread) {
      return;
    }
    setAttachError(undefined);
    setDetachError(undefined);
    setAttaching(true);
    try {
      let attachPath = path;
      if (attachPath === undefined) {
        const picked = await props.desktopApi.pickDirectoryFromDisk();
        if (picked.canceled) {
          return;
        }
        attachPath = picked.path;
      }
      const attached = await props.desktopApi.attachDirectoryToThread({
        backend: props.thread.source,
        threadId: props.thread.id,
        path: attachPath,
        preferredBackend: props.thread.source,
      });
      if (!attached.ok) {
        setAttachError(attached.message);
        return;
      }
      await props.onRefreshNavigation?.();
    } catch (error) {
      const details = error instanceof Error && error.message ? ` ${error.message}` : "";
      setAttachError(`Could not attach the folder.${details}`);
    } finally {
      setAttaching(false);
    }
  };
  const detachDirectory = async (directory: LinkedDirectory): Promise<void> => {
    if (!props.desktopApi?.detachDirectoryFromThread) {
      return;
    }
    setAttachError(undefined);
    setDetachError(undefined);
    setDetachingDirectoryId(directory.id);
    try {
      const detached = await props.desktopApi.detachDirectoryFromThread({
        backend: props.thread.federation?.ref.backend ?? props.thread.source,
        federationTarget: props.thread.federation?.ref.target,
        threadId: props.thread.federation?.ref.threadId ?? props.thread.id,
        directory,
      });
      if (!detached.ok) {
        setDetachError(detached.message);
        return;
      }
      await props.onRefreshNavigation?.();
    } catch (error) {
      const details = error instanceof Error && error.message ? ` ${error.message}` : "";
      setDetachError(`Could not update linked folders.${details}`);
    } finally {
      setDetachingDirectoryId(undefined);
    }
  };

  // Git writes run in the thread's primary checkout, on the instance that
  // owns it. A peer's thread names its owner, which runs them when it can.
  const gitActionTarget = resolveThreadGitActionTarget(props.thread);
  const gitBackend = gitActionTarget?.backend;
  const gitThreadId = gitActionTarget?.threadId;
  const gitOwnerInstanceId = gitActionTarget?.federationTarget?.scope === "remote"
    ? gitActionTarget.federationTarget.instanceId
    : undefined;
  // Kept by identity: the dialog re-reads the checkout when its target changes.
  const gitOwner = useMemo(
    () => (gitBackend && gitThreadId
      ? {
        backend: gitBackend,
        threadId: gitThreadId,
        ...(gitOwnerInstanceId ? { federationTarget: { scope: "remote" as const, instanceId: gitOwnerInstanceId } } : {}),
      }
      : undefined),
    [gitBackend, gitOwnerInstanceId, gitThreadId],
  );
  const switchApi = gitOwner ? props.desktopApi?.switchThreadBranch : undefined;
  const readPlan = gitOwner ? props.desktopApi?.readThreadCommitPushPlan : undefined;
  const draftMessage = gitOwner ? props.desktopApi?.draftThreadCommitMessage : undefined;
  const commitAndPush = gitOwner ? props.desktopApi?.commitAndPushThread : undefined;
  // Kept by identity: the rail renders on every streamed delta.
  const commitPushApi = useMemo<CommitPushApi | undefined>(
    () => (readPlan && draftMessage && commitAndPush
      ? {
        readThreadCommitPushPlan: readPlan,
        draftThreadCommitMessage: draftMessage,
        commitAndPushThread: commitAndPush,
      }
      : undefined),
    [commitAndPush, draftMessage, readPlan],
  );
  const turnRunning = isNavigationThreadRunning(props.thread);
  // Per thread: the section outlives a thread switch, and a peer's switch can
  // take minutes, so one thread's switch settling must not end another's.
  const [switchingTo, setSwitchingTo] = useState<Readonly<Record<string, string>>>({});
  // Per thread, like switchingTo: one thread's result never replaces or
  // clears another's.
  const [gitNotes, setGitNotes] = useState<Readonly<Record<string, GitNote>>>({});
  const setGitNote = (thread: string, next: GitNote | undefined): void => {
    setGitNotes(({ [thread]: _previous, ...rest }) => (next ? { ...rest, [thread]: next } : rest));
  };
  const [commitOpenFor, setCommitOpenFor] = useState<string>();
  const switching = switchingTo[threadKey];
  const note = gitNotes[threadKey];
  const refreshAfterGitWrite = async (): Promise<void> => {
    if (gitOwner) {
      void props.desktopApi?.refreshThreadGitWorkingState?.({ ...gitOwner, trigger: "user" })
        .catch(() => undefined);
    }
    await props.onRefreshNavigation?.();
  };
  const switchBranch = async (next: string): Promise<void> => {
    if (!switchApi || !gitOwner || switching) return;
    const thread = threadKey;
    setGitNote(thread, undefined);
    setSwitchingTo((current) => ({ ...current, [thread]: next }));
    try {
      const result = await switchApi({ ...gitOwner, branch: next });
      if (!result.ok) {
        setGitNote(thread, { tone: "error", text: result.message });
        return;
      }
      await refreshAfterGitWrite();
    } catch (error) {
      const details = error instanceof Error && error.message ? ` ${error.message}` : "";
      setGitNote(thread, { tone: "error", text: `Could not switch branches.${details}` });
    } finally {
      setSwitchingTo(({ [thread]: _settled, ...rest }) => rest);
    }
  };

  const folderMenu = (directory: LinkedDirectory, primary: boolean): DetailsRowMenuEntry[] => {
    const checkout = directory.worktreePath ?? directory.path;
    const entries: DetailsRowMenuEntry[] = [];
    if (primary && props.handoff) {
      const handoff = props.handoff;
      for (const direction of handoff.directions) {
        entries.push({
          kind: "item",
          key: `handoff:${direction}`,
          label: formatWorkspaceHandoffDirection(direction),
          disabled: handoff.isDisabled(direction),
          onSelect: () => handoff.onRequest(direction),
        });
      }
    }
    if (canShareStorage && directory.kind === "worktree") {
      if (entries.length > 0) entries.push({ kind: "separator", key: "storage-separator" });
      entries.push({
        kind: "item",
        key: "share-storage",
        label: "Share storage",
        onSelect: () => setStorageFor({ thread: threadKey, directory: directory.id }),
      });
    }
    if (primary && restorableSnapshots.length > 0) {
      entries.push({ kind: "heading", key: "snapshots", label: "Worktree snapshots" });
      for (const snapshot of restorableSnapshots) {
        entries.push({
          kind: "item",
          key: `restore:${snapshot.id}`,
          label: `Restore ${pathBaseName(snapshot.worktreePath)}`,
          detail: describeSnapshot(snapshot),
          disabled: !props.onRestoreWorktree,
          onSelect: () => {
            void props.onRestoreWorktree?.(props.thread, snapshot.snapshotRef, snapshot.worktreePath);
          },
        });
      }
    }
    if (entries.length > 0) entries.push({ kind: "separator", key: "copy-separator" });
    entries.push({
      kind: "item",
      key: "copy-path",
      label: "Copy path",
      detail: checkout,
      onSelect: () => { void copyText(checkout); },
    });
    // The folder the thread works in stays; so does a thread's only folder.
    if (props.desktopApi?.detachDirectoryFromThread
      && directories.length > 1
      && directory !== resolvedPrimary) {
      const detaching = detachingDirectoryId === directory.id;
      entries.push({
        kind: "item",
        key: "detach",
        label: detaching ? "Detaching" : "Detach",
        danger: true,
        disabled: detaching,
        onSelect: () => { void detachDirectory(directory); },
      });
    }
    return entries;
  };

  const renderFolder = (directory: LinkedDirectory, primary: boolean) => {
    const checkout = directory.worktreePath ?? directory.path;
    const selected = directory === gitTarget;
    const Icon = directory.kind === "worktree" ? WorktreeIcon : FolderIcon;
    return (
      <li key={directory.id} className={`details-row details-row--folder${primary ? " details-row--primary" : ""}${
        selected && directories.length > 1 ? " is-selected" : ""}`}>
        <Icon size={14} aria-hidden="true" className="details-row__icon" />
        <span className="details-row__text">
          {directories.length > 1 ? (
            <button
              type="button"
              className="details-row__title details-row__title-button"
              aria-pressed={selected}
              aria-label={`Show git for ${directory.label}`}
              onClick={() => setGitTargetFor({ thread: threadKey, directory: directory.id })}
            >
              {directory.label}
            </button>
          ) : (
            <span className="details-row__title">{directory.label}</span>
          )}
          <TooltipValue
            label={`Path for ${directory.label}`}
            value={checkout}
            onBlur={props.hideTooltip}
            onShowTooltip={props.showTooltip}
          >
            <small className="details-row__subtitle">{checkout}</small>
          </TooltipValue>
        </span>
        <span className={`details-row__badge${directory.kind === "worktree" && primary ? " details-row__badge--accent" : ""}`}>
          {!primary ? "attached" : directory.kind === "worktree" ? "worktree" : "local"}
        </span>
        <DetailsRowMenu
          label={`Folder actions for ${directory.label}`}
          entries={folderMenu(directory, primary)}
          onOpenChange={props.onPortaledInteractionChange}
        />
      </li>
    );
  };

  const branch = gitTarget
    ? gitTarget.gitBranch ?? (gitTarget === primaryDirectory ? props.thread.gitBranch : undefined)
    : props.thread.gitBranch;
  const targetPrs = gitTarget === primaryDirectory
    ? primaryFolderPullRequests(props.thread)
    : (props.thread.prs ?? []).filter((pr) => pullRequestMatchesRepositoryKey(pr, gitTarget?.repositoryKey));
  const matchesRepoPrefix = createRepoPrefixMatcher(props.thread, props.thread.prs ?? []);
  const stackIndex = targetPrs.length > 0 ? indexStackMemberships(props.thread) : undefined;
  const workingState = gitTarget === primaryDirectory ? props.thread.gitWorkingState : undefined;
  const onPrimary = Boolean(gitTarget) && gitTarget === primaryDirectory;
  // Branch names come from the owner's repository: a worktree shares its
  // repository's branches.
  // Keyed by primitives: every streamed delta brings a fresh thread, and
  // resolving scans every tracked project.
  const branchFolderId = onPrimary && switchApi ? gitTarget?.id : undefined;
  const branchFolderPath = onPrimary && switchApi ? gitTarget?.path : undefined;
  const remoteGitOwner = Boolean(gitOwner?.federationTarget);
  const branchGitStatus = useMemo(
    () => (branchFolderId !== undefined && branchFolderPath !== undefined
      ? resolveBranchPickerGitStatus({
        directory: { id: branchFolderId, path: branchFolderPath },
        remoteOwner: remoteGitOwner,
        trackedProjectsAreOwners: isFederationViewerWindow(),
        ownerWorkspaceDirectories: props.ownerWorkspaceDirectories,
        trackedDirectories: props.trackedDirectories,
      })
      : undefined),
    [branchFolderId, branchFolderPath, props.ownerWorkspaceDirectories, props.trackedDirectories, remoteGitOwner],
  );
  const branchOptions = useMemo(
    () => buildLocalBranchPickerOptions(branch, branchGitStatus ? { gitStatus: branchGitStatus } : undefined),
    [branch, branchGitStatus],
  );
  const landedBranch = onPrimary
    ? (props.thread.observedGitBranch?.trim() || branch)
    : branch;
  const landedPr = useMemo(
    () => resolveLandedPullRequest({
      prs: targetPrs,
      gitWorkingState: workingState,
      branch: landedBranch,
      repositoryKey: gitTarget?.repositoryKey ?? props.thread.primaryGitRepository,
    }),
    [gitTarget?.repositoryKey, landedBranch, props.thread.primaryGitRepository, targetPrs, workingState],
  );
  // The owner's dirtyFiles already counts untracked files.
  const changedFiles = workingState?.dirtyFiles ?? 0;
  const unpushedCommits = landedPr ? 0 : (workingState?.unpushedCommits ?? 0);
  const showCommitPush = onPrimary && Boolean(commitPushApi) && (changedFiles > 0 || unpushedCommits > 0);
  const branchEyebrow = turnRunning
    ? "Switching waits for the current turn to finish"
    : changedFiles > 0
      ? "Commit or stash this checkout's changes before switching"
      : "Switch this thread's checkout to";
  const hasRecordedDirectory = directories.length === 0 && Boolean(props.thread.projectKey?.trim());

  if (directories.length === 0 && !hasRecordedDirectory && !canAttachDirectory) {
    return null;
  }

  return (
    <section className="context-panel__section details-section" aria-labelledby={headingId}
      data-details-section="folders">
      <h3 id={headingId} className="details-section__heading">Folders &amp; git</h3>
      {attachError ? (
        <p className="context-empty context-empty--warning">{attachError}</p>
      ) : null}
      {detachError ? (
        <p className="context-empty context-empty--error" role="alert">{detachError}</p>
      ) : null}
      {primaryDirectory ? (
        <ul className="details-rows" aria-label="Primary folder">
          {renderFolder(primaryDirectory, true)}
        </ul>
      ) : hasRecordedDirectory ? (
        <ul className="details-rows" aria-label="Primary folder">
          <li className="details-row details-row--folder details-row--primary">
            <FolderIcon size={14} aria-hidden="true" className="details-row__icon" />
            <span className="details-row__text">
              <span className="details-row__title">{pathBaseName(props.thread.projectKey!)}</span>
              <TooltipValue
                label="Recorded working directory path"
                value={props.thread.projectKey!}
                onBlur={props.hideTooltip}
                onShowTooltip={props.showTooltip}
              >
                <small className="details-row__subtitle">{props.thread.projectKey}</small>
              </TooltipValue>
            </span>
            {/* Nothing here stats the path: an empty `linkedDirectories`
                means no project was resolved, which is not the same as the
                directory being gone. */}
            <span className="details-row__badge">not linked</span>
            <CopyValueButton
              label="Copy recorded working directory"
              value={props.thread.projectKey!}
              onBlur={props.hideTooltip}
              onCopy={handleCopyPath}
              onShowTooltip={props.showTooltip}
            />
          </li>
        </ul>
      ) : null}
      {gitTarget || hasRecordedDirectory ? (
        <ul className="details-rows" aria-label={gitTarget ? `Git for ${gitTarget.label}` : "Git"}>
          {branch ? (
            <li className="details-row">
              {onPrimary && switchApi ? (
                // Never disabled while switching: a disabled trigger drops
                // keyboard focus to <body>. `switchBranch` ignores a second pick.
                <BranchPicker
                  ariaLabel="Branch"
                  eyebrow={branchEyebrow}
                  options={branchOptions}
                  portal
                  trigger={{
                    className: "details-row__action",
                    content: (
                      <>
                        <BranchIcon size={14} aria-hidden="true" className="details-row__icon" />
                        <span className="details-row__text">
                          <span className="details-row__title details-row__mono">
                            {switching ? `Switching to ${switching}` : branch}
                          </span>
                        </span>
                        <ChevronDownIcon size={12} aria-hidden="true" className="details-row__icon" />
                      </>
                    ),
                  }}
                  value={branch}
                  onChange={(next) => { void switchBranch(next); }}
                  onOpenChange={props.onPortaledInteractionChange}
                />
              ) : (
                <>
                  <BranchIcon size={14} aria-hidden="true" className="details-row__icon" />
                  <span className="details-row__text">
                    <span className="details-row__title details-row__mono">{branch}</span>
                  </span>
                </>
              )}
              <CopyValueButton
                label="Copy branch name"
                value={branch}
                onBlur={props.hideTooltip}
                onCopy={handleCopyPath}
                onShowTooltip={props.showTooltip}
              />
            </li>
          ) : null}
          {showCommitPush ? (
            <li className="details-row">
              <button
                type="button"
                className="details-row__action"
                aria-haspopup="dialog"
                onClick={() => {
                  setGitNote(threadKey, undefined);
                  setCommitOpenFor(threadKey);
                }}
              >
                <CommitIcon size={14} aria-hidden="true" className="details-row__icon" />
                <span className="details-row__text">
                  <span className="details-row__title">{changedFiles > 0 ? "Commit & push" : "Push"}</span>
                </span>
                {/* One fact, so the title never truncates at the rail's width:
                    what the commit takes, or what the push sends. */}
                <span className="details-row__meta">
                  {changedFiles > 0 ? `${changedFiles} changed` : `${unpushedCommits} unpushed`}
                </span>
              </button>
            </li>
          ) : null}
          {gitTarget === primaryDirectory && props.onShowChanges ? (
            <li className="details-row">
              <button type="button" className="details-row__action" onClick={props.onShowChanges}>
                <EditsIcon size={14} aria-hidden="true" className="details-row__icon" />
                <span className="details-row__text">
                  <span className="details-row__title">
                    Changes
                    {workingState?.baseBranch ? (
                      <span className="details-row__muted"> vs {workingState.baseBranch}</span>
                    ) : null}
                  </span>
                </span>
                {workingState ? <WorkingStateMeta state={workingState} landed={Boolean(landedPr)} /> : null}
              </button>
            </li>
          ) : null}
          {targetPrs.map((pr, index) => {
            const stackMember = stackIndex?.forPr(pr);
            return (
            <li key={`${pr.provider}/${pr.org}/${pr.repo}#${pr.number}`} className="details-row details-row--pr">
              {/* The sidebar row's chip and card, opening beside the chip: the
                  thread's PRs are its attachments, so the card can merge them. */}
              <ThreadRowPrChip
                thread={props.thread}
                pr={pr}
                stackMember={stackMember ?? null}
                stackShowsTag={stackMember ? stackIndex?.showsTag(stackMember, pr) : false}
                showRepoPrefix={matchesRepoPrefix(pr)}
                cardPlacement="inline"
                // The card sits partly outside an unpinned rail.
                onCardOpenChange={props.onPrCardOpenChange}
                onOpen={openExternalUrl}
              />
              <span className="details-row__text">
                {props.onShowPullRequests ? (
                  <button type="button" className="details-row__title details-row__title-button"
                    aria-label={`Show #${pr.number} in PRs`}
                    onClick={props.onShowPullRequests}>
                    {pr.title?.trim() || `${pr.org}/${pr.repo}`}
                  </button>
                ) : (
                  <span className="details-row__title">{pr.title?.trim() || `${pr.org}/${pr.repo}`}</span>
                )}
              </span>
              {index === 0 && gitTarget === primaryDirectory ? props.autoFix : null}
            </li>
            );
          })}
        </ul>
      ) : null}
      {note ? (
        <p
          className={`context-empty${note.tone === "error" ? " context-empty--error" : ""}`}
          role={note.tone === "error" ? "alert" : "status"}
        >
          {note.text}
        </p>
      ) : null}
      {commitPushApi && gitOwner && commitOpenFor === threadKey ? (
        <CommitPushDialog
          api={commitPushApi}
          target={gitOwner}
          turnActive={turnRunning}
          onClose={() => setCommitOpenFor(undefined)}
          onDone={(result) => {
            setGitNote(threadKey, {
              tone: "status",
              text: result.commit
                ? `Committed ${result.commit} and pushed to ${result.remote}/${result.branch}.`
                : `Pushed to ${result.remote}/${result.branch}.`,
            });
            void refreshAfterGitWrite();
          }}
        />
      ) : null}
      {attachedDirectories.length > 0 ? (
        <>
          <div className="details-rule" role="separator" />
          <ul className="details-rows" aria-label="Attached folders">
            {attachedDirectories.map((directory) => renderFolder(directory, false))}
          </ul>
        </>
      ) : null}
      {canAttachDirectory && nativePickingDisabled ? (
        <button
          className="details-row details-row--add"
          data-tooltip={REMOTE_NATIVE_PICKER_TOOLTIP}
          disabled
          title={REMOTE_NATIVE_PICKER_TOOLTIP}
          type="button"
        >
          <FolderPlusIcon size={14} aria-hidden="true" className="details-row__icon" />
          <span className="details-row__title">Attach folder</span>
        </button>
      ) : canAttachDirectory ? (
        // The composer's project picker: tracked projects first, then
        // "Add directory…" for a folder PwrAgent does not track yet.
        <ProjectPicker
          directories={attachableDirectories}
          disabled={attaching}
          picking={attaching}
          portal
          trigger={{
            className: "details-row details-row--add",
            ariaLabel: "Attach folder",
            content: (
              <>
                <FolderPlusIcon size={14} aria-hidden="true" className="details-row__icon" />
                <span className="details-row__title">{attaching ? "Attaching" : "Attach folder"}</span>
              </>
            ),
          }}
          onOpenChange={props.onPortaledInteractionChange}
          onSelect={(directory) => {
            if (directory.path) void attachDirectory(directory.path);
          }}
          onPickFromDisk={() => { void attachDirectory(); }}
        />
      ) : null}
      {storageApi && storageDirectory ? (
        <WorktreeStorageDialog
          api={storageApi}
          label={storageDirectory.label}
          target={{
            backend: props.thread.source,
            threadId: props.thread.id,
            worktreePath: storageDirectory.worktreePath ?? storageDirectory.path,
          }}
          turnActive={props.thread.threadStatus === "active"}
          onClose={() => setStorageFor(undefined)}
        />
      ) : null}
      {props.worktreeArchiveError ? (
        <p className="context-empty context-empty--error">
          {props.worktreeArchiveError}
        </p>
      ) : null}
    </section>
  );
});

function WorkingStateMeta(props: {
  state: NonNullable<NavigationThreadSummary["gitWorkingState"]>;
  landed?: boolean;
}) {
  const { state, landed } = props;
  const ahead = landed ? 0 : (state.baseAheadCommitCount ?? 0);
  const dirty = state.dirtyAdditions > 0 || state.dirtyDeletions > 0;
  const changedCount = Math.max(state.dirtyFiles, state.untrackedFiles);
  if (!dirty && ahead === 0 && changedCount === 0) {
    return <span className="details-row__meta">{landed ? "merged" : "clean"}</span>;
  }
  return (
    <span className="details-row__meta">
      {dirty ? (
        <span aria-label={`${state.dirtyAdditions} lines added and ${state.dirtyDeletions} removed, uncommitted`}>
          <span className="details-row__add">+{state.dirtyAdditions}</span>
          {" "}
          <span className="details-row__del">−{state.dirtyDeletions}</span>
        </span>
      ) : changedCount > 0 ? (
        <span>{changedCount} changed</span>
      ) : null}
      {ahead > 0 ? <span>{dirty || changedCount > 0 ? " · " : ""}{ahead} ahead</span> : null}
    </span>
  );
}

/**
 * The PRs of the primary folder. A thread whose primary repository is not
 * known yet, or that has one folder, owns every PR attached to it.
 */
function primaryFolderPullRequests(thread: NavigationThreadSummary): PrSummary[] {
  const primary = primaryWorkspacePullRequests(thread);
  if (primary.length > 0) return primary;
  return thread.linkedDirectories.length <= 1 ? thread.prs ?? [] : [];
}

function describeSnapshot(snapshot: WorktreeSnapshotSummary): string {
  if (snapshot.state === "hibernated") {
    return snapshot.hibernatedAt ? `Hibernated ${formatTimestamp(snapshot.hibernatedAt)}` : "hibernated";
  }
  return snapshot.archivedAt ? formatTimestamp(snapshot.archivedAt) : "archived";
}

/** Snapshots whose checkout is gone and can come back from them. */
function isRestorableSnapshot(snapshot: WorktreeSnapshotSummary): boolean {
  return snapshot.state === "archived" || snapshot.state === "hibernated";
}

export function dedupeLinkedProjectDirectories(
  directories: NavigationThreadSummary["linkedDirectories"],
): NavigationThreadSummary["linkedDirectories"] {
  const seen = new Set<string>();
  const deduped: NavigationThreadSummary["linkedDirectories"] = [];
  for (const directory of directories) {
    const key = [
      directory.kind,
      normalizeLinkedProjectPath(directory.path),
      normalizeLinkedProjectPath(directory.worktreePath ?? ""),
    ].join("\0");
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);
    deduped.push(directory);
  }
  return deduped;
}

/**
 * Tracked projects a thread can still attach: each has a local path (a peer's
 * placeholder project has none here), and none is already one of the
 * thread's folders, as a source checkout or a worktree. Order is kept.
 */
export function listAttachableDirectories(
  tracked: readonly NavigationDirectoryView[],
  linked: readonly LinkedDirectory[],
): NavigationDirectoryView[] {
  // Compared as the dedupe above compares them: "/repo/" is "/repo".
  const linkedPaths = new Set<string>();
  for (const directory of linked) {
    linkedPaths.add(normalizeLinkedProjectPath(directory.path));
    if (directory.worktreePath) linkedPaths.add(normalizeLinkedProjectPath(directory.worktreePath));
  }
  return tracked.filter((directory) => directory.path !== undefined
    && directory.localAvailability !== "unconfigured"
    && !linkedPaths.has(normalizeLinkedProjectPath(directory.path)));
}
