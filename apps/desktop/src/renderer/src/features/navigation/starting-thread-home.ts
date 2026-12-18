import { canonicalizeNavigationPath } from "@pwragent/shared/directory-navigation";
import {
  findRemoteHomeDirectoryIndex,
  indexRemoteHomeDirectories,
  remoteThreadPlaceholderDirectory,
} from "@pwragent/shared/federation-project-match";
import {
  isRemoteFederationTarget,
  type FederationRemoteTarget,
  type FederationTarget,
} from "@pwragent/shared/contracts/federation";
import {
  type NavigationDirectorySummary,
  type NavigationLaunchpadDraft,
  type NavigationThreadSummary,
} from "@pwragent/shared/contracts/navigation";
import { isWindowsFilesystemPath } from "@pwragent/shared/path-display";

/** What a starting row carries that decides where it renders. */
export type StartingThreadPlacement = {
  directoryKey: string;
  directoryLabel: string;
  launchpad: Pick<NavigationLaunchpadDraft, "directoryPath">;
  parentThreadKey?: string;
  target?: FederationTarget;
};

type HomeCandidate = Pick<NavigationDirectorySummary, "checkoutPaths" | "key" | "kind" | "label" | "localAvailability" | "path">;

/**
 * Whether main files this starting thread by `findRemoteHomeDirectoryIndex`:
 * a peer's root thread in this machine's list. A federation window shows the
 * peer's own list, where the launchpad's key is the thread's row, and a
 * sub-thread lands under its parent's row, not a project's.
 */
function isPeerThreadInLocalList(
  creation: StartingThreadPlacement,
  windowTarget: FederationRemoteTarget | undefined,
): boolean {
  return Boolean(creation.target
    && isRemoteFederationTarget(creation.target)
    && creation.target.instanceId !== windowTarget?.instanceId
    && !creation.parentThreadKey);
}

/**
 * A peer's thread as its owner will report it, as far as its home goes.
 *
 * Every backend reports the thread's working directory as `projectKey`, and
 * the home rule then reads only the linked directory it names: the
 * launchpad's directory, or its worktree. `@`-referenced directories link
 * after the thread starts and never change the home, so they are left out.
 */
function startingPeerThread(
  creation: StartingThreadPlacement,
): Pick<NavigationThreadSummary, "linkedDirectories" | "projectKey"> {
  const [, directoryKind, keyPath = ""] = /^(directory|workspace):(.+)$/.exec(creation.directoryKey) ?? [];
  const path = creation.launchpad.directoryPath?.trim() || keyPath;
  if (!path) return { linkedDirectories: [] };
  return {
    linkedDirectories: [{
      id: creation.directoryKey,
      kind: "local",
      label: creation.directoryLabel,
      path,
      ...(directoryKind === "workspace" ? { scratchWorkspaceRoot: keyPath } : {}),
    }],
    projectKey: path,
  };
}

/**
 * The project row a starting thread lands in: the row its thread's row will
 * render in, so the starting row never moves when the thread arrives.
 *
 * A thread on the machine whose list this is lands in its launchpad's own
 * row. A peer's thread in this machine's list does not: its launchpad names
 * the peer's directory, keyed by the peer's path, and main files the thread
 * under a local project by `findRemoteHomeDirectoryIndex`. The starting row
 * asks that rule about the directories the thread will link, even when the
 * peer's path happens to equal a local one, because main does too.
 *
 * The lookup yields undefined when no project row will take the start.
 */
export function indexStartingThreadHomes(
  directories: readonly HomeCandidate[],
  /** The peer a federation window shows; absent in this machine's window. */
  windowTarget?: FederationRemoteTarget,
): (creation: StartingThreadPlacement) => string | undefined {
  let local: { keys: Set<string>; checkouts: Map<string, string>; canonical: Map<string, string> } | undefined;
  let remote: ReturnType<typeof indexRemoteHomeDirectories> | undefined;
  return (creation) => {
    if (isPeerThreadInLocalList(creation, windowTarget)) {
      const index = findRemoteHomeDirectoryIndex(directories, startingPeerThread(creation),
        remote ??= indexRemoteHomeDirectories(directories));
      return index === undefined ? undefined : directories[index]?.key;
    }
    if (!local) {
      const keys = new Set<string>();
      const checkouts = new Map<string, string>();
      const canonical = new Map<string, string>();
      const remember = (map: Map<string, string>, key: string, group: string) => {
        if (!map.has(key)) map.set(key, group);
      };
      for (const directory of directories) {
        keys.add(directory.key);
        remember(canonical, canonicalizeNavigationPath(directory.key), directory.key);
        for (const checkout of directory.checkoutPaths ?? []) {
          const key = `directory:${checkout}`;
          remember(checkouts, key, directory.key);
          remember(canonical, canonicalizeNavigationPath(key), directory.key);
        }
      }
      local = { keys, checkouts, canonical };
    }
    if (local.keys.has(creation.directoryKey)) return creation.directoryKey;
    const checkout = local.checkouts.get(creation.directoryKey);
    if (checkout !== undefined) return checkout;
    // The owner resolves verified case aliases. Only normalize separators here.
    const [, checkoutPath] = /^directory:(.+)$/.exec(creation.directoryKey) ?? [];
    if (!checkoutPath || !isWindowsFilesystemPath(checkoutPath)) return undefined;
    return local.canonical.get(`directory:${canonicalizeNavigationPath(checkoutPath)}`);
  };
}

/**
 * The list with the placeholder project each starting peer thread will
 * create. Main adds a placeholder row, at the end of the list, for a peer's
 * thread whose project has no row here. Drawing it while the thread starts
 * puts the starting row where its thread lands. Once the thread lands, main's
 * own placeholder has the same key and this one steps aside.
 */
export function withStartingPlaceholderDirectories<Directory extends HomeCandidate>(
  directories: readonly Directory[],
  creations: readonly StartingThreadPlacement[] | undefined,
  windowTarget: FederationRemoteTarget | undefined,
  /** The list's own row for main's placeholder summary. */
  toDirectory: (placeholder: NavigationDirectorySummary) => Directory,
): readonly Directory[] {
  let candidates: Directory[] | undefined;
  let lookup: ReturnType<typeof indexRemoteHomeDirectories> | undefined;
  for (const creation of creations ?? []) {
    if (!isPeerThreadInLocalList(creation, windowTarget)) continue;
    candidates ??= [...directories];
    lookup ??= indexRemoteHomeDirectories(candidates);
    const thread = startingPeerThread(creation);
    if (findRemoteHomeDirectoryIndex(candidates, thread, lookup) !== undefined) continue;
    const placeholder = remoteThreadPlaceholderDirectory(thread);
    if (!placeholder || lookup.byKey.has(placeholder.key)) continue;
    candidates.push(toDirectory(placeholder));
    lookup.append(candidates.length - 1);
  }
  return candidates && candidates.length > directories.length ? candidates : directories;
}
