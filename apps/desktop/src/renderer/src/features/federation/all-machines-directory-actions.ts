import type { NavigationRelativePinMove } from "@pwragent/shared/contracts/navigation";
import type { ConsolidatedProjectGroup } from "@pwragent/shared/federation-project-consolidation";
import type { NavigationDirectoryView as NavigationDirectorySummary } from "../../lib/navigation-loaded-rows";
import type { useThreadNavigation } from "../../lib/useThreadNavigation";

type ThreadNavigationApi = ReturnType<typeof useThreadNavigation>;

/**
 * Resolve a consolidated All Machines directory key (`consolidated:*`) to the
 * local owner's underlying `directory:*` or `workspace:*` key, when this
 * machine owns a checkout of the project. Returns `undefined` for remote-only
 * consolidated projects that have no local checkout.
 */
export function resolveAllMachinesLocalDirectoryKey(
  directoryKey: string,
  consolidatedGroups: readonly ConsolidatedProjectGroup[],
): string | undefined {
  if (!directoryKey.startsWith("consolidated:")) {
    return directoryKey;
  }
  const group = consolidatedGroups.find((candidate) => candidate.groupKey === directoryKey);
  return group?.members.find((member) => member.isLocal)?.directoryKey;
}

/**
 * Resolve a consolidated All Machines directory summary into a directory object
 * carrying the local owner's real `directory:*` / `workspace:*` key and path.
 * Returns `undefined` when the consolidated project has no local checkout.
 */
export function resolveAllMachinesLocalDirectory(
  directory: NavigationDirectorySummary,
  consolidatedGroups: readonly ConsolidatedProjectGroup[],
): NavigationDirectorySummary | undefined {
  if (!directory.key.startsWith("consolidated:")) {
    return directory;
  }
  const group = consolidatedGroups.find((candidate) => candidate.groupKey === directory.key);
  const localMember = group?.members.find((member) => member.isLocal);
  if (!localMember) {
    return undefined;
  }
  return {
    ...directory,
    key: localMember.directoryKey,
    ...(localMember.path !== undefined ? { path: localMember.path } : {}),
  };
}

/**
 * Resolve consolidated keys inside a `NavigationRelativePinMove` to local owner
 * directory keys. Returns `undefined` if a required key has no local checkout.
 */
export function resolveAllMachinesPinMove(
  move: NavigationRelativePinMove | undefined,
  consolidatedGroups: readonly ConsolidatedProjectGroup[],
): NavigationRelativePinMove | undefined {
  if (!move) return undefined;
  const resolvedKey = resolveAllMachinesLocalDirectoryKey(move.key, consolidatedGroups);
  if (!resolvedKey) return undefined;
  if ("anchorKey" in move && typeof move.anchorKey === "string") {
    const resolvedAnchor = resolveAllMachinesLocalDirectoryKey(move.anchorKey, consolidatedGroups);
    if (!resolvedAnchor) return undefined;
    return { key: resolvedKey, anchorKey: resolvedAnchor, placement: move.placement };
  }
  return { ...move, key: resolvedKey };
}

export type AllMachinesDirectoryActionHandlers = {
  openDirectoryLaunchpad: ThreadNavigationApi["openDirectoryLaunchpad"];
  setDirectoryPin: ThreadNavigationApi["setDirectoryPin"];
  reorderDirectoryPins: ThreadNavigationApi["reorderDirectoryPins"];
  setDirectoryThreadsCollapsed: ThreadNavigationApi["setDirectoryThreadsCollapsed"];
  setDirectorySettledCollapsed: ThreadNavigationApi["setDirectorySettledCollapsed"];
  setDirectorySnoozedCollapsed: ThreadNavigationApi["setDirectorySnoozedCollapsed"];
  removeDirectory: (directory: NavigationDirectorySummary) => Promise<void>;
  setProjectForgeAutomation: ThreadNavigationApi["setProjectForgeAutomation"];
};

/**
 * Wrap directory preference and launchpad actions for the All Machines window
 * so `consolidated:*` keys are translated to the local owner's real
 * `directory:*` / `workspace:*` key before IPC, instead of failing persistence
 * on synthetic keys.
 */
export function buildAllMachinesDirectoryActions(params: {
  isAllMachinesWindow: boolean;
  consolidatedGroups: readonly ConsolidatedProjectGroup[];
  navigation: ThreadNavigationApi;
  refreshLocal: () => void;
}): AllMachinesDirectoryActionHandlers {
  const { isAllMachinesWindow, consolidatedGroups, navigation, refreshLocal } = params;
  if (!isAllMachinesWindow) {
    return {
      openDirectoryLaunchpad: navigation.openDirectoryLaunchpad,
      setDirectoryPin: navigation.setDirectoryPin,
      reorderDirectoryPins: navigation.reorderDirectoryPins,
      setDirectoryThreadsCollapsed: navigation.setDirectoryThreadsCollapsed,
      setDirectorySettledCollapsed: navigation.setDirectorySettledCollapsed,
      setDirectorySnoozedCollapsed: navigation.setDirectorySnoozedCollapsed,
      removeDirectory: (directory) => navigation.removeDirectory(directory.key),
      setProjectForgeAutomation: navigation.setProjectForgeAutomation,
    };
  }

  return {
    openDirectoryLaunchpad: async (directory, preferredBackend) => {
      const localDir = resolveAllMachinesLocalDirectory(directory, consolidatedGroups);
      if (!localDir) return false;
      return await navigation.openDirectoryLaunchpad(localDir, preferredBackend);
    },
    setDirectoryPin: async (directory, pinned) => {
      const localDir = resolveAllMachinesLocalDirectory(directory, consolidatedGroups);
      if (!localDir) return;
      await navigation.setDirectoryPin(localDir, pinned);
      refreshLocal();
    },
    reorderDirectoryPins: async (directoryKeys, move) => {
      const resolvedKeys = directoryKeys
        .map((key) => resolveAllMachinesLocalDirectoryKey(key, consolidatedGroups))
        .filter((key): key is string => Boolean(key));
      if (resolvedKeys.length === 0) return;
      const resolvedMove = resolveAllMachinesPinMove(move, consolidatedGroups);
      await navigation.reorderDirectoryPins(resolvedKeys, resolvedMove);
      refreshLocal();
    },
    setDirectoryThreadsCollapsed: async (directory, collapsed) => {
      const localDir = resolveAllMachinesLocalDirectory(directory, consolidatedGroups);
      if (!localDir) return;
      await navigation.setDirectoryThreadsCollapsed(localDir, collapsed);
      refreshLocal();
    },
    setDirectorySettledCollapsed: navigation.setDirectorySettledCollapsed
      ? async (directory, collapsed) => {
          const localDir = resolveAllMachinesLocalDirectory(directory, consolidatedGroups);
          if (!localDir) return;
          await navigation.setDirectorySettledCollapsed?.(localDir, collapsed);
          refreshLocal();
        }
      : undefined,
    setDirectorySnoozedCollapsed: navigation.setDirectorySnoozedCollapsed
      ? async (directory, collapsed) => {
          const localDir = resolveAllMachinesLocalDirectory(directory, consolidatedGroups);
          if (!localDir) return;
          await navigation.setDirectorySnoozedCollapsed?.(localDir, collapsed);
          refreshLocal();
        }
      : undefined,
    removeDirectory: async (directory) => {
      const localKey = resolveAllMachinesLocalDirectoryKey(directory.key, consolidatedGroups);
      if (!localKey) return;
      await navigation.removeDirectory(localKey);
      refreshLocal();
    },
    setProjectForgeAutomation: async (directory, automation, options) => {
      const localDir = resolveAllMachinesLocalDirectory(directory, consolidatedGroups);
      if (!localDir) return;
      await navigation.setProjectForgeAutomation(localDir, automation, options);
      refreshLocal();
    },
  };
}
