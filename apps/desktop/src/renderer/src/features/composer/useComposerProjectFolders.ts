import { useContext, useEffect, useRef } from "react";
import type { NavigationLaunchpadDraft } from "@pwragent/shared/contracts/navigation";
import type { DesktopApi } from "../../lib/desktop-api";
import { isSameWorktreeSubthreadLaunchpad } from "../../lib/subthread-launchpads";
import { tildifyPath } from "../../lib/tildify-path";
import type { MoveProjectTarget } from "../navigation/MoveProjectDialog";
import { revealInFileManagerLabel } from "../navigation/project-header-card";
import { ProjectFolderActionsContext } from "../navigation/useProjectMove";
import type { AppNoticeToastNotice } from "../notifications/AppNoticeToast";
import {
  isDirectoryMissing,
  useDirectoryReferenceCard,
  type DirectoryReferenceCardController,
  type ReferencedDirectory,
} from "./DirectoryReferenceCard";

export type ComposerProjectFoldersProps = {
  desktopApi?: Pick<DesktopApi, "copyText" | "platform">;
  directory?: ReferencedDirectory;
  directories?: readonly ReferencedDirectory[];
  launchpad?: Pick<NavigationLaunchpadDraft, "directoryKey" | "directoryKind" | "directoryLabel" | "directoryPath">;
  onShowNotice?: (notice: AppNoticeToastNotice) => void;
  onMoveProject?: (directory: MoveProjectTarget, returnFocus?: HTMLElement | null) => void;
  onRevealPath?: (path: string, label: string) => void;
};

/**
 * The composer's view of the folders it names: the hover card on referenced
 * folders, and the notice a launchpad raises when its folder has no branches
 * to show, because Git failed or because the folder is gone from disk.
 *
 * Move or Relink and Show in Finder come from the props when a caller passes
 * them, and otherwise from the window (`ProjectFolderActionsContext`). Neither
 * applies to a peer's folders (`localFilesystem` false): those are paths on
 * that machine, moved from its own window.
 */
export function useComposerProjectFolders(
  props: ComposerProjectFoldersProps,
  localFilesystem: boolean,
): DirectoryReferenceCardController {
  const windowActions = useContext(ProjectFolderActionsContext);
  const onMoveProject = localFilesystem
    ? props.onMoveProject ?? windowActions.onMoveProject
    : undefined;
  const onRevealPath = localFilesystem
    ? props.onRevealPath ?? windowActions.onRevealPath
    : undefined;
  const card = useDirectoryReferenceCard({
    desktopApi: props.desktopApi,
    directories: props.directories,
    onMoveProject,
    onReveal: onRevealPath,
    revealLabel: onRevealPath ? revealInFileManagerLabel(props.desktopApi?.platform) : undefined,
  });
  useLaunchpadFolderNotice(props, onMoveProject);
  return card;
}

function useLaunchpadFolderNotice(
  props: ComposerProjectFoldersProps,
  onMoveProject: ComposerProjectFoldersProps["onMoveProject"],
): void {
  const launchpadBranchStatusApplies =
    props.launchpad?.directoryKind === "directory" &&
    !isSameWorktreeSubthreadLaunchpad(props.launchpad.directoryKey);
  // A checkout gone from disk is not a Git failure to report: Git's own
  // `cannot change to …` line says nothing about what to do next.
  const launchpadDirectoryMissingPath =
    launchpadBranchStatusApplies && isDirectoryMissing(props.directory)
      ? props.directory?.path ?? props.launchpad?.directoryPath
      : undefined;
  const launchpadBranchStatusError =
    launchpadBranchStatusApplies &&
    !launchpadDirectoryMissingPath &&
    props.directory?.gitStatus?.syncState === "status-unavailable"
      ? props.directory.gitStatus.statusUnavailableReason ??
        "Git did not return branch information."
      : undefined;
  const launchpadBranchStatusDirectoryKey = props.launchpad?.directoryKey;
  const launchpadBranchStatusDirectoryLabel = props.launchpad?.directoryLabel;
  const showLaunchpadBranchStatusNotice = props.onShowNotice;
  // Read when the notice's button is pressed: the directory row and the
  // callback change identity on every navigation refresh, and the notice
  // must not be raised again for each one.
  const launchpadMissingDirectory = launchpadDirectoryMissingPath ? props.directory : undefined;
  const moveMissingLaunchpadProjectRef = useRef<(() => void) | undefined>(undefined);
  moveMissingLaunchpadProjectRef.current = launchpadMissingDirectory && onMoveProject
    ? () => onMoveProject(launchpadMissingDirectory)
    : undefined;
  const canMoveMissingLaunchpadProject = moveMissingLaunchpadProjectRef.current !== undefined;
  useEffect(() => {
    if (
      !launchpadBranchStatusDirectoryKey ||
      !launchpadBranchStatusDirectoryLabel ||
      !showLaunchpadBranchStatusNotice
    ) {
      return;
    }
    if (launchpadDirectoryMissingPath) {
      showLaunchpadBranchStatusNotice({
        autoDismiss: false,
        revealOnArrival: true,
        id: `launchpad-directory-missing:${launchpadBranchStatusDirectoryKey}:${launchpadDirectoryMissingPath}`,
        title: "Folder not found",
        message: `${launchpadBranchStatusDirectoryLabel} isn't at ${tildifyPath(launchpadDirectoryMissingPath)} anymore.`,
        detail: canMoveMissingLaunchpadProject
          ? "Point PwrAgent at where the folder lives now to start threads here. Other machines can still start threads in it."
          : "Other machines can still start threads in it.",
        tone: "warning",
        ...(canMoveMissingLaunchpadProject
          ? {
            actions: [{
              label: "Locate Folder…",
              tone: "primary" as const,
              onClick: () => moveMissingLaunchpadProjectRef.current?.(),
            }],
          }
          : {}),
      });
      return;
    }
    if (!launchpadBranchStatusError) {
      return;
    }

    showLaunchpadBranchStatusNotice({
      autoDismiss: false,
      id: `launchpad-branches-unavailable:${launchpadBranchStatusDirectoryKey}:${launchpadBranchStatusError}`,
      title: "Branches unavailable",
      message: `PwrAgent couldn't load branches for ${launchpadBranchStatusDirectoryLabel}.`,
      detail: launchpadBranchStatusError,
      tone: "warning",
    });
  }, [
    launchpadBranchStatusError,
    launchpadBranchStatusDirectoryKey,
    launchpadBranchStatusDirectoryLabel,
    canMoveMissingLaunchpadProject,
    launchpadDirectoryMissingPath,
    showLaunchpadBranchStatusNotice,
  ]);
}
