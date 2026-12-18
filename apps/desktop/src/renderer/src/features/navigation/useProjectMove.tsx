import {
  createContext,
  useCallback,
  useMemo,
  useState,
  type ReactNode,
  type RefObject,
} from "react";
import type { DesktopApi } from "../../lib/desktop-api";
import { MoveProjectDialog, type MoveProjectTarget } from "./MoveProjectDialog";

/** What any surface can do with a project's folder, provided by the window. */
export type ProjectFolderActions = {
  /** Opens Move or Relink Project; `returnFocus` gets focus back on close. */
  onMoveProject?: (directory: MoveProjectTarget, returnFocus?: HTMLElement | null) => void;
  /** Show in Finder (or the platform's file manager). */
  onRevealPath?: (path: string, label: string) => void;
};

/**
 * The window's folder actions, for surfaces deep in the thread view (the
 * composer's folder card and its missing-folder notice) that would otherwise
 * need the actions threaded through every view between them and the window.
 */
export const ProjectFolderActionsContext = createContext<ProjectFolderActions>({});

type MoveProjectState = {
  target: MoveProjectTarget & { path: string };
  returnFocus: RefObject<HTMLElement | null>;
};

/**
 * Move or Relink Project for one window: the open dialog, the action that
 * opens it, and the folder actions every surface shares. The window renders
 * `dialog` once and provides `actions` through `ProjectFolderActionsContext`.
 */
export function useProjectMove(
  desktopApi: Pick<DesktopApi, "preflightMoveProject" | "moveProject" | "pickDirectoryFromDisk"> | undefined,
  onRevealPath: ((path: string, label: string) => void) | undefined,
  dismissNotice: (id: string) => void,
  launchpads: {
    selectedLaunchpad?: { directoryKey: string };
    selectDirectoryLaunchpad: (directoryKey: string) => unknown;
  },
): { actions: ProjectFolderActions; dialog: ReactNode } {
  const [state, setState] = useState<MoveProjectState>();
  const preflight = desktopApi?.preflightMoveProject;
  const move = desktopApi?.moveProject;
  const pickDirectory = desktopApi?.pickDirectoryFromDisk;
  const openMoveProject = useCallback(
    (directory: MoveProjectTarget, returnFocus?: HTMLElement | null): void => {
      if (!directory.path) return;
      setState({
        target: { ...directory, path: directory.path },
        returnFocus: { current: returnFocus ?? null },
      });
    },
    [],
  );
  const available = Boolean(preflight && move);
  const actions = useMemo<ProjectFolderActions>(() => ({
    ...(available ? { onMoveProject: openMoveProject } : {}),
    ...(onRevealPath ? { onRevealPath } : {}),
  }), [available, onRevealPath, openMoveProject]);
  const pickFolder = useMemo(
    () => pickDirectory
      ? async (): Promise<string | undefined> => {
        const picked = await pickDirectory();
        return picked.canceled ? undefined : picked.path;
      }
      : undefined,
    [pickDirectory],
  );
  const dialog = state && preflight && move ? (
    <MoveProjectDialog
      key={state.target.path}
      target={state.target}
      preflight={preflight}
      move={move}
      pickFolder={pickFolder}
      returnFocus={state.returnFocus}
      onClose={() => setState(undefined)}
      onMoved={(response) => {
        // The launchpad's missing-folder notice is answered, and a launchpad
        // open on the old path follows the project to its new one.
        const sourceKey = `directory:${response.sourcePath}`;
        dismissNotice(`launchpad-directory-missing:${sourceKey}:${response.sourcePath}`);
        dismissNotice(`launchpad-directory-missing:${state.target.key}:${response.sourcePath}`);
        dismissNotice(`launchpad-directory-missing:${state.target.key}:${state.target.path}`);
        if (
          launchpads.selectedLaunchpad?.directoryKey === sourceKey
          || launchpads.selectedLaunchpad?.directoryKey === state.target.key
        ) {
          launchpads.selectDirectoryLaunchpad(`directory:${response.targetPath}`);
        }
      }}
    />
  ) : null;
  return { actions, dialog };
}
