import type {
  DirectoryLaunchpadOverlayState,
  DirectoryOverlayState,
  NavigationDirectoryGitStatus,
  NavigationDirectorySummary,
  NavigationThreadSummary,
  ProjectCheckoutGroup,
  ProjectPathRedirect,
} from "./contracts/navigation.js";
import type { LinkedDirectorySummary } from "./contracts/normalized-app-server.js";
import {
  buildThreadIdentityKey,
  isRemoteLaunchpadStorageKey,
  isSubthreadLaunchpadKey,
} from "./contracts/navigation.js";
import { compareThreadsByCreatedAtDesc } from "./thread-pins.js";
import {
  isDefaultProjectForgeAutomation,
  resolveProjectForgeAutomation,
} from "./project-forge-automation.js";
import {
  isToolManagedWorktreePath,
} from "./worktree-paths.js";

export type DirectoryDescriptor = Pick<
  NavigationDirectorySummary,
  "key" | "kind" | "label" | "path"
>;

/**
 * Whether a new thread in this directory can get its own worktree. Only the
 * directory's owner has the Git status this reads.
 */
export function directoryOffersWorktree(
  directory: Pick<NavigationDirectorySummary, "kind" | "path" | "gitStatus"> | undefined,
): boolean {
  if (!directory?.path || directory.kind !== "directory") {
    return false;
  }
  if (directory.gitStatus?.worktreeCreationAvailable !== undefined) {
    return directory.gitStatus.worktreeCreationAvailable;
  }
  return Boolean(
    directory.gitStatus?.currentBranch
    || (directory.gitStatus?.baseBranches?.length ?? 0) > 0
    || (directory.gitStatus?.branches?.length ?? 0) > 0,
  );
}

function pathBaseName(value?: string): string {
  if (!value) {
    return value ?? "";
  }

  const normalized = value.replace(/[\\/]+$/, "");
  const parts = normalized.split(/[\\/]/).filter(Boolean);
  return parts.at(-1) ?? normalized;
}

// Canonicalize a filesystem path for use as a stable navigation identity:
// forward slashes and no trailing separator. This is what collapses a single
// logical directory keyed via different representations into ONE row — on
// Windows the same repo/worktree can arrive as `C:\…` (codex/git native) and as
// `C:/…` (the forward slashes we normalize codex/git paths to elsewhere), and
// without this they produce two `directory:` keys → duplicate folders. No-op on
// already-POSIX paths (no backslashes, no trailing slash).
// Exported because a test that builds a `directory:` key or compares a stored
// directory path by hand has to build it the way this module does. Desktop E2E
// specs spelled several of these with `path.join` / `path.sep`, which is native
// on Windows — so the key they wrote never matched the one the app stored, and
// one spec's hand-written key registered a SECOND row for a directory that was
// already listed. Assert against the contract, not against a restatement of it.
export function canonicalizeNavigationPath(value: string): string {
  return value.replace(/\\/g, "/").replace(/\/+$/, "");
}

/**
 * A key that two spellings of one folder share: canonical separators, and,
 * where the file system ignores case (Windows), lower case. Compare keys;
 * never show or register one, since it loses the folder's real case.
 */
export function navigationPathIdentity(value: string, ignoreCase: boolean): string {
  const canonical = canonicalizeNavigationPath(value);
  return ignoreCase ? canonical.toLowerCase() : canonical;
}

export function directoryIncludesCheckout(
  directory: Pick<NavigationDirectorySummary, "key" | "checkoutPaths">,
  checkoutKey: string,
): boolean {
  return directory.key === checkoutKey
    || Boolean(directory.checkoutPaths?.some((path) => `directory:${path}` === checkoutKey));
}

function normalizeComparablePath(value?: string): string | undefined {
  const normalized = value?.trim();
  return normalized ? canonicalizeNavigationPath(normalized) || undefined : undefined;
}

export function normalizeGitOriginUrl(value?: string): string | undefined {
  const trimmed = value?.trim();
  if (!trimmed) {
    return undefined;
  }

  const sshMatch = trimmed.match(/^git@([^:]+):(.+)$/i);
  let candidate = sshMatch
    ? `${sshMatch[1]}/${sshMatch[2]}`
    : trimmed.replace(/^[a-z]+:\/\//i, "");
  // Local remotes remain valid identities for Git handoffs. Callers that
  // advertise cross-machine projects must filter those paths themselves.
  if (!sshMatch && /^[a-z]+:\/\//i.test(trimmed) && !/^file:/i.test(trimmed)) {
    const url = trimmed.match(/^[a-z]+:\/\/(?:[^/?#]*@)?([^/?#]+)(\/[^?#]*)/i);
    if (!url) {
      return undefined;
    }
    candidate = `${url[1]}${url[2]}`;
  }
  const normalized = candidate
    .replace(/\.git$/i, "")
    .replace(/^ssh\//i, "")
    .replace(/^\/+/, "")
    .replace(/\/+$/, "")
    .toLowerCase();

  return normalized || undefined;
}

export const SCRATCH_WORKSPACE_LABEL = "Scratch";

export function formatDirectoryDisplayLabel(
  directory: { kind?: string; label?: string } | undefined,
): string | undefined {
  if (!directory) {
    return undefined;
  }
  if (directory.kind === "workspace") {
    return SCRATCH_WORKSPACE_LABEL;
  }
  return directory.label;
}

function isInternalDirectoryLabel(value?: string): boolean {
  return Boolean(value?.startsWith("directory:") || value?.startsWith("workspace:"));
}

function displayDirectoryLabel(params: {
  kind?: DirectoryDescriptor["kind"];
  label?: string;
  path?: string;
}): string {
  if (params.kind === "workspace") {
    return SCRATCH_WORKSPACE_LABEL;
  }

  const label = params.label?.trim();
  if (label && !isInternalDirectoryLabel(label)) {
    return label;
  }

  return pathBaseName(params.path) || label || "Directory";
}

function pathFromDirectoryKey(directoryKey: string): string | undefined {
  const directoryPath = directoryKey.startsWith("directory:")
    ? directoryKey.slice("directory:".length)
    : directoryKey.startsWith("workspace:")
      ? directoryKey.slice("workspace:".length)
      : undefined;
  return directoryPath?.trim() || undefined;
}

const LEGACY_SCRATCH_DIR_NAME = /^\d{4}-\d{2}-\d{2}-[0-9a-f]{6}$/i;

function matchScratchProjectsRoot(value: string): string | undefined {
  const scratchWorkspaceRootMatch = value.match(
    /^(.*[\\/]\.pwrag(?:ent|nt)(?:[\\/]profiles[\\/][^\\/]+)?[\\/]projects)$/,
  );
  if (scratchWorkspaceRootMatch) {
    return scratchWorkspaceRootMatch[1];
  }

  const scratchWorkspaceMatch = value.match(
    /^(.*[\\/]\.pwrag(?:ent|nt)(?:[\\/]profiles[\\/][^\\/]+)?[\\/]projects)[\\/][^\\/]+$/,
  );
  if (scratchWorkspaceMatch) {
    return scratchWorkspaceMatch[1];
  }

  const outpostScratchWorkspaceMatch = value.match(
    /^(.*[\\/]\.pwragent[\\/]projects[\\/][^\\/]+)[\\/][^\\/]+$/,
  );
  return outpostScratchWorkspaceMatch?.[1];
}

/** Match scratch paths against the owning instance's configured roots. Sibling
 * profiles under the same instance root can then be excluded by its allowlist. */
export function findConfiguredScratchProjectsRoot(
  pathname: string | undefined,
  workspaceRoots: readonly string[],
  { includeDescendants = false } = {},
): string | undefined {
  const path = normalizeComparablePath(pathname);
  if (!path) return undefined;

  const normalizedRoots = workspaceRoots
    .map((candidate) => normalizeComparablePath(candidate))
    .filter((root): root is string => Boolean(root));

  for (const root of normalizedRoots) {
    const ignoreCase = /^(?:[a-z]:\/|\/\/)/i.test(root);
    const rootKey = navigationPathIdentity(root, ignoreCase);
    const pathKey = navigationPathIdentity(path, ignoreCase);
    if (isScratchProjectsPath(pathKey, rootKey, includeDescendants)) return root;

    const profilesPrefix = rootKey.match(/^(.*\/profiles\/)[^/]+\/projects$/)?.[1];
    if (profilesPrefix && pathKey.startsWith(profilesPrefix)) {
      const sibling = pathKey.slice(profilesPrefix.length).match(/^([^/]+\/projects)(?:\/|$)/)?.[1];
      if (sibling) {
        const siblingKey = profilesPrefix + sibling;
        if (isScratchProjectsPath(pathKey, siblingKey, includeDescendants)) return path.slice(0, siblingKey.length);
      }
      continue;
    }

    // Outpost scratch roots live outside `profiles/` at `<root>/projects/<profile>`.
    // Require a child segment after the sibling profile name so legacy
    // `<root>/projects/<scratch>` paths stay matched by `<root>/projects`.
    // When `<root>/projects` is itself an active configured root (default profile)
    // and `includeDescendants` is enabled, do not mistake a legacy
    // `<YYYY-MM-DD>-<hex>` scratch workspace for a sibling profile.
    const projectsPrefix = rootKey.match(/^(.*\/projects\/)[^/]+$/)?.[1];
    if (!projectsPrefix || !pathKey.startsWith(projectsPrefix)) continue;
    const siblingProfile = pathKey.slice(projectsPrefix.length).match(/^([^/]+)\//)?.[1];
    if (!siblingProfile) continue;
    const legacyProjectsKey = projectsPrefix.slice(0, -1);
    const hasActiveLegacyProjectsRoot = normalizedRoots.some(
      (candidate) => navigationPathIdentity(candidate, ignoreCase) === legacyProjectsKey,
    );
    if (includeDescendants && hasActiveLegacyProjectsRoot && LEGACY_SCRATCH_DIR_NAME.test(siblingProfile)) {
      continue;
    }
    const siblingKey = projectsPrefix + siblingProfile;
    if (isScratchProjectsPath(pathKey, siblingKey, includeDescendants)) return path.slice(0, siblingKey.length);
  }
  return undefined;
}

function isScratchProjectsPath(path: string, root: string, includeDescendants: boolean): boolean {
  if (path === root) return true;
  if (!path.startsWith(`${root}/`)) return false;
  const parts = path.slice(root.length + 1).split("/");
  return (includeDescendants || parts.length === 1)
    && parts.every((part) => part && part !== "." && part !== "..");
}

function matchCodexChatsRoot(value: string): string | undefined {
  const codexChatsRootMatch = value.match(
    /^(.*[\\/]Documents[\\/]Codex)(?:[\\/]\d{4}-\d{2}-\d{2}(?:[\\/].*)?)?$/,
  );
  return codexChatsRootMatch?.[1];
}

/** True for a Codex app chat folder (`~/Documents/Codex/<date>/…`), the
 * directories `classifyDirectory` files under "Codex Chats". */
export function isCodexChatsDirectory(directory: Pick<LinkedDirectorySummary, "path">): boolean {
  return matchCodexChatsRoot(canonicalizeNavigationPath(directory.path)) !== undefined;
}

/**
 * Classify a linked directory into the row the Directories lens would file
 * it under: scratch checkouts collapse into one "Scratch" pseudo-
 * directory, Codex chat dirs into "Codex Chats", worktrees onto their repo
 * root. Exported so the Star Map groups threads by the same brain — twenty
 * scratch chats must read as one Scratch cloud, not twenty hash-named
 * bodies.
 */
export function classifyDirectory(
  directory: LinkedDirectorySummary,
): DirectoryDescriptor {
  // Canonicalize separators up front so a directory keyed via different path
  // representations (Windows `C:\…` vs the forward-slashed `C:/…` we normalize
  // codex/git paths to) collapses to ONE directory row instead of duplicating.
  const path = canonicalizeNavigationPath(directory.path);

  // Older owners and callers can omit the configured root. Recognize both
  // current and pre-rebrand home directory names in that case.
  const scratchProjectsRoot = directory.scratchWorkspaceRoot ?? matchScratchProjectsRoot(path);
  if (scratchProjectsRoot) {
    return {
      key: `workspace:${scratchProjectsRoot}`,
      kind: "workspace",
      label: SCRATCH_WORKSPACE_LABEL,
      path: scratchProjectsRoot,
    };
  }

  const codexChatsRoot = matchCodexChatsRoot(path);
  if (codexChatsRoot) {
    return {
      key: `directory:${codexChatsRoot}`,
      kind: "directory",
      label: "Codex Chats",
      path: codexChatsRoot,
    };
  }

  const repoWorktreeMatch = path.match(
    /^(.*)[\\/]\.worktrees[\\/][^\\/]+(?:[\\/].*)?$/,
  );
  // A local folder can use this naming convention without being a Git
  // worktree. Only fold entries identified as worktrees onto their repo;
  // plain folders must keep the same key as their registered launchpad.
  if (directory.kind === "worktree" && repoWorktreeMatch) {
    const canonicalPath = repoWorktreeMatch[1];
    return {
      key: `directory:${canonicalPath}`,
      kind: "directory",
      label: pathBaseName(canonicalPath),
      path: canonicalPath,
    };
  }

  // Leading `(?:[A-Za-z]:)?` accepts a Windows drive prefix (C:/…); without it
  // the `^[\\/]` anchor only matched POSIX-absolute paths and codex worktrees
  // on Windows fell through to the generic fallback (wrong label, and no
  // chance to group by project name).
  const codexWorktreeMatch = path.match(
    /^(?:[A-Za-z]:)?[\\/].*[\\/]\.codex(?:[\\/]profiles[\\/][^\\/]+)?[\\/]worktrees[\\/][^\\/]+[\\/]([^\\/]+)(?:[\\/].*)?$/,
  );
  if (codexWorktreeMatch) {
    return {
      key: `directory:${path}`,
      kind: "directory",
      label: codexWorktreeMatch[1],
      path,
    };
  }

  return {
    key: `directory:${path}`,
    kind: "directory",
    label: displayDirectoryLabel({
      kind: "directory",
      label: directory.label,
      path,
    }),
    path,
  };
}

export function classifyDirectoryInProfile(
  directory: LinkedDirectorySummary,
  workspaceRoots: readonly string[] | undefined,
): DirectoryDescriptor {
  // Unstamped sibling profiles still need classification for the owner
  // allowlist. Only active roots are sent as workspace links to viewers.
  const root = directory.kind === "local" && !directory.scratchWorkspaceRoot && workspaceRoots?.length
    ? findConfiguredScratchProjectsRoot(directory.path, workspaceRoots) : undefined;
  return classifyDirectory(root ? { ...directory, scratchWorkspaceRoot: root } : directory);
}

function collectStablePathByLabel(
  threads: NavigationThreadSummary[],
  workspaceRoots: readonly string[] | undefined,
  redirectMap: ReadonlyMap<string, string>,
): Map<string, string | undefined> {
  const pathsByLabel = new Map<string, Set<string>>();

  for (const thread of threads) {
    for (const directory of thread.linkedDirectories) {
      const descriptor = classifyDirectoryInProfile(directory, workspaceRoots);
      if (!descriptor.path || descriptor.kind !== "directory") {
        continue;
      }
      if (isToolManagedWorktreePath(descriptor.path)) {
        continue;
      }
      const effectivePath =
        redirectMap.size > 0
          ? redirectMap.get(redirectPathIdentity(descriptor.path)) ?? descriptor.path
          : descriptor.path;
      const effectiveLabel = effectivePath !== descriptor.path
        ? displayDirectoryLabel({
            kind: "directory",
            label: pathBaseName(effectivePath),
            path: effectivePath,
          })
        : descriptor.label;
      const paths = pathsByLabel.get(effectiveLabel) ?? new Set<string>();
      paths.add(effectivePath);
      pathsByLabel.set(effectiveLabel, paths);
      if (effectiveLabel !== descriptor.label) {
        const legacyPaths = pathsByLabel.get(descriptor.label) ?? new Set<string>();
        legacyPaths.add(effectivePath);
        pathsByLabel.set(descriptor.label, legacyPaths);
      }
    }
  }

  return new Map(
    [...pathsByLabel.entries()].map(([label, paths]) => [
      label,
      paths.size === 1 ? [...paths][0] : undefined,
    ]),
  );
}

// A registered project can be a standalone checkout inside a managed tree.
// Test the parent path so registering the managed root itself still
// groups it with its primary repository.
export function isRegisteredWorktreeSubdirectory(
  path: string | undefined,
  launchpad: DirectoryLaunchpadOverlayState | undefined,
): boolean {
  if (!path || launchpad?.registeredAt == null || launchpad.directoryKind !== "directory") return false;
  const canonical = canonicalizeNavigationPath(path);
  const end = canonical.lastIndexOf("/");
  return end > 0 && isToolManagedWorktreePath(canonical.slice(0, end));
}

function collectManagedWorktreeDescriptorByOrigin(
  threads: NavigationThreadSummary[],
  launchpads?: Record<string, DirectoryLaunchpadOverlayState | undefined>,
): Map<string, DirectoryDescriptor> {
  const descriptorsByOrigin = new Map<string, DirectoryDescriptor>();

  for (const thread of threads) {
    const origin = normalizeGitOriginUrl(thread.gitOriginUrl);
    if (!origin || descriptorsByOrigin.has(origin)) {
      continue;
    }

    for (const directory of thread.linkedDirectories) {
      const descriptor = classifyDirectory(directory);
      if (!descriptor.path || !isToolManagedWorktreePath(descriptor.path)) {
        continue;
      }
      if (isRegisteredWorktreeSubdirectory(descriptor.path, launchpads?.[descriptor.key])) continue;
      descriptorsByOrigin.set(origin, descriptor);
      break;
    }
  }

  return descriptorsByOrigin;
}

function normalizeDirectoryDescriptor(
  descriptor: DirectoryDescriptor,
  params: {
    managedWorktreeOriginDescriptor?: DirectoryDescriptor;
    stablePath?: string;
  },
): DirectoryDescriptor {
  if (descriptor.path && isToolManagedWorktreePath(descriptor.path)) {
    if (params.stablePath) {
      return {
        ...descriptor,
        key: `directory:${params.stablePath}`,
        path: params.stablePath,
      };
    }

    return params.managedWorktreeOriginDescriptor ?? descriptor;
  }

  if (descriptor.path || descriptor.kind !== "directory" || !params.stablePath) {
    return descriptor;
  }

  return {
    ...descriptor,
    key: `directory:${params.stablePath}`,
    path: params.stablePath,
  };
}

// INVARIANT: a thread is listed under exactly ONE parent directory row.
// When a thread's linked directories resolve to multiple distinct rows — e.g.
// a tool-managed worktree that couldn't be remapped onto its repo (no stable
// path, no shared git origin), a thread linked to genuinely different repos, or
// a stale backfilled relationship whose path drifted from the live one — we must
// NOT add the thread to every row. Doing so makes the same thread appear (and
// highlight as "selected") under two/three parent folders at once, which the
// product forbids. Pick a single canonical "home" row instead.
//
// Preference order: see `orderByHomePreference`.
function pickHomeDirectory(
  descriptors: DirectoryDescriptor[],
): DirectoryDescriptor | undefined {
  return orderByHomePreference(descriptors, (descriptor) => descriptor.path)[0];
}

/**
 * Order a thread's directories by which one should be its home row. The
 * owner's directory rows and a viewer's mount of a remote thread both use
 * this, so one thread files under the same project on every machine.
 *
 *   1. A stable repo/local/workspace directory over an ephemeral
 *      tool-managed worktree folder, so the thread groups under its project
 *      (the main checkout) rather than a throwaway worktree folder.
 *   2. Existing linked-directory order, so provider/home metadata keeps
 *      precedence over user-attached secondary directories until true
 *      multi-homed directory listings are implemented.
 *
 * `pathOf` returns the classified directory path. A `kind: "worktree"` link
 * classifies to its repository checkout, so it is a project, not a folder
 * to demote.
 */
export function orderByHomePreference<T>(
  items: readonly T[],
  pathOf: (item: T) => string | undefined,
): T[] {
  return items
    .map((item) => ({ item, demoted: isToolManagedWorktreePath(pathOf(item)) }))
    .sort((left, right) => Number(left.demoted) - Number(right.demoted))
    .map(({ item }) => item);
}

function ensureSummary(
  summaries: Map<string, NavigationDirectorySummary>,
  descriptor: DirectoryDescriptor,
): NavigationDirectorySummary {
  const existing = summaries.get(descriptor.key);
  if (existing) {
    return existing;
  }

  const created: NavigationDirectorySummary = {
    key: descriptor.key,
    kind: descriptor.kind,
    label: descriptor.label,
    path: descriptor.path,
    threadKeys: [],
    needsAttentionCount: 0,
  };
  summaries.set(descriptor.key, created);
  return created;
}

function workspaceRootSet(
  workspaceRoots?: string[],
): Set<string> | undefined {
  const roots = new Set(
    (workspaceRoots ?? [])
      .map(normalizeComparablePath)
      .filter((root): root is string => Boolean(root)),
  );
  return roots.size > 0 ? roots : undefined;
}

function isAllowedWorkspaceRoot(
  descriptor: DirectoryDescriptor,
  allowedWorkspaceRoots: Set<string> | undefined,
): boolean {
  if (descriptor.kind !== "workspace" || !allowedWorkspaceRoots) {
    return true;
  }

  const workspacePath = normalizeComparablePath(descriptor.path);
  return Boolean(workspacePath && allowedWorkspaceRoots.has(workspacePath));
}

export function hasPersistableLaunchpadState(
  launchpad: DirectoryLaunchpadOverlayState,
): boolean {
  return launchpad.registeredAt != null || (!launchpad.hiddenFromDirectoryList && (
    Boolean(launchpad.prompt?.trim()) ||
    (launchpad.imageAttachments?.length ?? 0) > 0 ||
    (launchpad.fileAttachments?.length ?? 0) > 0 ||
    launchpad.settingsTouchedAt != null
  ));
}

function compareWorkspaceSummaryPreference(
  left: NavigationDirectorySummary,
  right: NavigationDirectorySummary,
  preferredWorkspaceRoots?: string[],
): number {
  if (preferredWorkspaceRoots && preferredWorkspaceRoots.length > 0) {
    const rootRank = new Map(
      preferredWorkspaceRoots.map((root, index) => [root, index]),
    );
    const leftRootRank =
      rootRank.get(normalizeComparablePath(left.path) ?? "") ?? Number.MAX_SAFE_INTEGER;
    const rightRootRank =
      rootRank.get(normalizeComparablePath(right.path) ?? "") ?? Number.MAX_SAFE_INTEGER;
    if (leftRootRank !== rightRootRank) {
      return leftRootRank - rightRootRank;
    }
  }

  const leftLaunchpadUpdatedAt = left.launchpad?.updatedAt ?? 0;
  const rightLaunchpadUpdatedAt = right.launchpad?.updatedAt ?? 0;
  const launchpadUpdatedDelta = rightLaunchpadUpdatedAt - leftLaunchpadUpdatedAt;
  if (launchpadUpdatedDelta !== 0) {
    return launchpadUpdatedDelta;
  }

  const updatedDelta = (right.latestUpdatedAt ?? 0) - (left.latestUpdatedAt ?? 0);
  return updatedDelta !== 0 ? updatedDelta : left.key.localeCompare(right.key);
}

function chooseWorkspaceSummary(
  workspaces: NavigationDirectorySummary[],
  preferredWorkspaceRoots?: string[],
): NavigationDirectorySummary {
  const withPendingLaunchpads = workspaces.filter(
    (workspace) =>
      workspace.launchpad && hasPersistableLaunchpadState(workspace.launchpad),
  );
  const candidates =
    withPendingLaunchpads.length > 0 ? withPendingLaunchpads : workspaces;
  return [...candidates].sort((left, right) =>
    compareWorkspaceSummaryPreference(left, right, preferredWorkspaceRoots),
  )[0]!;
}

function collapseWorkspaceSummaries(params: {
  summaries: NavigationDirectorySummary[];
  threads: NavigationThreadSummary[];
  workspaceRoots?: string[];
}): NavigationDirectorySummary[] {
  const workspaces = params.summaries.filter(
    (summary) => summary.kind === "workspace",
  );
  if (workspaces.length <= 1) {
    return params.summaries;
  }

  const preferred = chooseWorkspaceSummary(workspaces, params.workspaceRoots);
  const threadOrder = buildThreadCreationOrder(params.threads);
  const inboxByThreadKey = new Map(
    params.threads.map((thread) => [
      buildThreadIdentityKey(thread.source, thread.id),
      thread.inbox.inInbox,
    ]),
  );
  const threadKeys = [...new Set(workspaces.flatMap((summary) => summary.threadKeys))]
    .sort(
      (left, right) =>
        (threadOrder.get(left) ?? Number.MAX_SAFE_INTEGER) -
        (threadOrder.get(right) ?? Number.MAX_SAFE_INTEGER),
    );
  const latestUpdatedAt = Math.max(
    ...workspaces.map((summary) => summary.latestUpdatedAt ?? 0),
  );

  return [
    {
      ...preferred,
      threadKeys,
      needsAttentionCount: threadKeys.reduce(
        (count, threadKey) => count + (inboxByThreadKey.get(threadKey) ? 1 : 0),
        0,
      ),
      latestUpdatedAt: latestUpdatedAt || undefined,
      launchpad: preferred.launchpad
        ? {
            ...preferred.launchpad,
            directoryKey: preferred.key,
            directoryKind: "workspace",
            directoryLabel: preferred.label,
            directoryPath: preferred.path,
          }
        : undefined,
    },
    ...params.summaries.filter((summary) => summary.kind !== "workspace"),
  ];
}

function buildThreadCreationOrder(
  threads: NavigationThreadSummary[],
): Map<string, number> {
  return new Map(
    [...threads]
      .sort(compareThreadsByCreatedAtDesc)
      .map((thread, index) => [
        buildThreadIdentityKey(thread.source, thread.id),
        index,
      ]),
  );
}

function sortDirectoryThreadKeysByCreation(
  summaries: NavigationDirectorySummary[],
  threads: NavigationThreadSummary[],
): NavigationDirectorySummary[] {
  const threadOrder = buildThreadCreationOrder(threads);

  return summaries.map((summary) => ({
    ...summary,
    // Deduplicate at materialization so building a large bucket doesn't scan
    // all the keys already collected for each incoming thread.
    threadKeys: [...new Set(summary.threadKeys)].sort(
      (left, right) =>
        (threadOrder.get(left) ?? Number.MAX_SAFE_INTEGER) -
        (threadOrder.get(right) ?? Number.MAX_SAFE_INTEGER),
    ),
  }));
}

/** Apply the saved preferences of this directory's own key. */
export function applyNavigationDirectoryOverlay(summary: NavigationDirectorySummary, overlay?: DirectoryOverlayState): void {
  if (!overlay || (summary.kind !== "directory" && summary.kind !== "workspace")) return;
  if (overlay.pinnedRank) summary.pinnedRank = overlay.pinnedRank;
  if (overlay.directoryThreadsCollapsed !== undefined) summary.directoryThreadsCollapsed = overlay.directoryThreadsCollapsed;
  if (overlay.settledCollapsed !== undefined) summary.settledCollapsed = overlay.settledCollapsed;
  if (overlay.snoozedCollapsed !== undefined) summary.snoozedCollapsed = overlay.snoozedCollapsed;
  if (overlay.forgeAutomation && summary.kind === "directory") {
    const automation = resolveProjectForgeAutomation(overlay.forgeAutomation);
    if (!isDefaultProjectForgeAutomation(automation)) summary.forgeAutomation = automation;
  }
}

function redirectPathIdentity(value: string): string {
  const canonical = canonicalizeNavigationPath(value);
  return navigationPathIdentity(canonical, /^[A-Za-z]:\//.test(canonical));
}

/**
 * Build a flattened, cycle-safe lookup map from moved/relinked source paths to
 * their final canonical destination paths. Keyed by `redirectPathIdentity` so
 * Windows drive paths match case-insensitively and separator spellings match.
 */
export function buildProjectPathRedirectMap(
  redirects?: readonly ProjectPathRedirect[],
): Map<string, string> {
  const direct = new Map<string, string>();
  for (const redirect of redirects ?? []) {
    const from = canonicalizeNavigationPath(redirect.fromPath?.trim() ?? "");
    const to = canonicalizeNavigationPath(redirect.toPath?.trim() ?? "");
    if (!from || !to) continue;
    const fromId = redirectPathIdentity(from);
    const toId = redirectPathIdentity(to);
    if (fromId === toId) {
      direct.delete(fromId);
      continue;
    }
    direct.set(fromId, to);
  }
  const flattened = new Map<string, string>();
  for (const [fromId, firstTarget] of direct) {
    let current = firstTarget;
    const visited = new Set<string>([fromId]);
    let hitCycle = false;
    while (true) {
      const currentId = redirectPathIdentity(current);
      if (visited.has(currentId)) {
        hitCycle = true;
        break;
      }
      visited.add(currentId);
      const next = direct.get(currentId);
      if (!next) break;
      current = next;
    }
    if (!hitCycle && redirectPathIdentity(current) !== fromId) {
      flattened.set(fromId, current);
    }
  }
  return flattened;
}

/**
 * Resolve a checkout path through recorded project-move redirects, returning
 * the final canonical path when redirected or the canonical input otherwise.
 */
export function resolveProjectPathRedirect(
  inputPath: string,
  redirects?: readonly ProjectPathRedirect[] | ReadonlyMap<string, string>,
): string {
  const canonical = canonicalizeNavigationPath(inputPath);
  if (!canonical || !redirects) return canonical;
  const map: ReadonlyMap<string, string> = redirects instanceof Map
    ? redirects
    : buildProjectPathRedirectMap(redirects as readonly ProjectPathRedirect[]);
  if (!map.size) return canonical;
  return map.get(redirectPathIdentity(canonical)) ?? canonical;
}

export function buildDirectorySummaries(params: {
  threads: NavigationThreadSummary[];
  launchpadsByKey?: Record<string, DirectoryLaunchpadOverlayState | undefined>;
  /** Compact owner indexes carry presence independently of private draft content. */
  launchpadPresenceKeys?: ReadonlySet<string>;
  gitStatusByKey?: Record<string, NavigationDirectoryGitStatus | undefined>;
  /**
   * Per-directory pin and display preferences, keyed by the same
   * directory key exposed on `NavigationDirectorySummary.key`.
   * `kind: "directory"` and `kind: "workspace"` summaries consume
   * these overlays; the unlinked pseudo-directory ignores them even
   * if a misbehaving caller stores one (defense in depth with the IPC
   * handler's validation).
   */
  directoryOverlayByKey?: Record<string, DirectoryOverlayState | undefined>;
  workspaceRoots?: string[];
  checkoutGroups?: readonly ProjectCheckoutGroup[];
  pathRedirects?: readonly ProjectPathRedirect[];
}): NavigationDirectorySummary[] {
  const summaries = new Map<string, NavigationDirectorySummary>();
  const redirectMap = buildProjectPathRedirectMap(params.pathRedirects);
  const stablePathByLabel = collectStablePathByLabel(params.threads, params.workspaceRoots, redirectMap);
  const managedWorktreeDescriptorByOrigin =
    collectManagedWorktreeDescriptorByOrigin(params.threads, params.launchpadsByKey);
  const allowedWorkspaceRoots = workspaceRootSet(params.workspaceRoots);

  for (const thread of params.threads) {
    const threadKey = buildThreadIdentityKey(thread.source, thread.id);

    if (thread.linkedDirectories.length === 0) {
      if (!thread.projectKey?.trim()) {
        const summary = ensureSummary(summaries, {
          key: "unlinked",
          kind: "unlinked",
          label: "No linked directory",
        });
        summary.threadKeys.push(threadKey);
        if (thread.inbox.inInbox) {
          summary.needsAttentionCount += 1;
        }
        summary.latestUpdatedAt = Math.max(summary.latestUpdatedAt ?? 0, thread.updatedAt ?? 0);
      }
      continue;
    }

    // Resolve every linked directory to its normalized row descriptor, deduped
    // by key. A thread linked to the same row via several representations
    // (repo + its own worktree, forward/back slashes, stale backfill) collapses
    // to one entry here.
    const descriptorsByKey = new Map<string, DirectoryDescriptor>();
    for (const directory of thread.linkedDirectories) {
      const descriptor = classifyDirectoryInProfile(directory, params.workspaceRoots);
      const stablePath = stablePathByLabel.get(descriptor.label);
      const origin = normalizeGitOriginUrl(thread.gitOriginUrl);
      const managedWorktreeOriginDescriptor =
        descriptor.path && isToolManagedWorktreePath(descriptor.path) && origin
          ? managedWorktreeDescriptorByOrigin.get(origin)
          : undefined;
      const registration = params.launchpadsByKey?.[descriptor.key];
      const baseNormalizedDescriptor = registration && isRegisteredWorktreeSubdirectory(descriptor.path, registration)
        ? { ...descriptor, label: displayDirectoryLabel({ ...descriptor, label: registration.directoryLabel }) }
        : normalizeDirectoryDescriptor(descriptor, { managedWorktreeOriginDescriptor, stablePath });
      const redirectedPath =
        baseNormalizedDescriptor.kind === "directory" && baseNormalizedDescriptor.path && redirectMap.size > 0
          ? redirectMap.get(redirectPathIdentity(baseNormalizedDescriptor.path))
          : undefined;
      const normalizedDescriptor = redirectedPath
        ? {
            ...baseNormalizedDescriptor,
            key: `directory:${redirectedPath}`,
            label: displayDirectoryLabel({
              kind: "directory",
              label: pathBaseName(redirectedPath),
              path: redirectedPath,
            }),
            path: redirectedPath,
          }
        : baseNormalizedDescriptor;
      if (!isAllowedWorkspaceRoot(normalizedDescriptor, allowedWorkspaceRoots)) {
        continue;
      }
      if (!descriptorsByKey.has(normalizedDescriptor.key)) {
        descriptorsByKey.set(normalizedDescriptor.key, normalizedDescriptor);
      }
    }

    // Enforce the one-row-per-thread invariant: even when the descriptors above
    // resolve to multiple distinct rows, the thread is added to exactly one.
    const homeDescriptor = pickHomeDirectory([...descriptorsByKey.values()]);
    if (!homeDescriptor) {
      continue;
    }
    const summary = ensureSummary(summaries, homeDescriptor);
    summary.threadKeys.push(threadKey);
    if (thread.inbox.inInbox) {
      summary.needsAttentionCount += 1;
    }
    summary.latestUpdatedAt = Math.max(
      summary.latestUpdatedAt ?? 0,
      thread.updatedAt ?? 0,
    );
  }

  for (const [directoryKey, launchpad] of Object.entries(params.launchpadsByKey ?? {})) {
    if (!launchpad || (!params.launchpadPresenceKeys?.has(directoryKey) && !hasPersistableLaunchpadState(launchpad))) {
      continue;
    }
    // Sub-thread launchpads (`subthread:<source>:<parent>:<mode>[:<machine>]`) are
    // thread-scoped drafts composed inline under their parent thread — they are
    // never a project directory. Synthesizing one into a Directories-lens row
    // duplicated the parent's real directory as a phantom entry that survived
    // cancelling ("create sub-thread" → type → cancel/navigate away). The live,
    // open composer resolves its draft from the renderer's `localLaunchpads`
    // merge, so skipping the persisted overlay row here only drops the leaked /
    // abandoned copies and never hides an active composer.
    if (isSubthreadLaunchpadKey(directoryKey)) {
      continue;
    }
    // A draft for a peer's directory is stored here under a key naming that
    // peer. It belongs to the peer's window, never to this machine's list.
    if (isRemoteLaunchpadStorageKey(directoryKey)) {
      continue;
    }
    const launchpadPath = launchpad.directoryPath ?? pathFromDirectoryKey(directoryKey);
    if (
      launchpad.directoryKind === "directory"
      && launchpadPath
      && redirectMap.size > 0
      && redirectMap.has(redirectPathIdentity(launchpadPath))
    ) {
      continue;
    }
    const launchpadLabel = displayDirectoryLabel({
      kind: launchpad.directoryKind,
      label: launchpad.directoryLabel,
      path: launchpadPath,
    });
    if (
      !isAllowedWorkspaceRoot(
        {
          key: directoryKey,
          kind: launchpad.directoryKind,
          label: launchpadLabel,
          path: launchpadPath,
        },
        allowedWorkspaceRoots,
      )
    ) {
      continue;
    }
    const summary = ensureSummary(summaries, {
      key: directoryKey,
      kind: launchpad.directoryKind,
      label: launchpadLabel,
      path: launchpadPath,
    });
    summary.launchpad = {
      ...launchpad,
      directoryLabel: launchpadLabel,
      directoryPath: launchpadPath,
    };
    summary.latestUpdatedAt = Math.max(summary.latestUpdatedAt ?? 0, launchpad.updatedAt);
  }

  for (const { preferredPath } of params.checkoutGroups ?? []) {
    ensureSummary(summaries, {
      key: `directory:${preferredPath}`, kind: "directory",
      label: pathBaseName(preferredPath), path: preferredPath,
    });
  }

  for (const [directoryKey, gitStatus] of Object.entries(params.gitStatusByKey ?? {})) {
    if (!gitStatus) {
      continue;
    }
    const summary = summaries.get(directoryKey);
    if (summary) {
      summary.gitStatus = gitStatus;
    }
  }

  // Per-directory overlay. Attach pin order and the sticky
  // Directory-threads disclosure preference to `kind: "directory"`
  // AND `kind: "workspace"` summaries — both are named entries the
  // user explicitly browses by clicking. The `unlinked` bucket is a
  // synthetic roll-up of threads with no linked directory and isn't
  // user-curated, so we skip it here even though the IPC handlers
  // also reject that key.
  for (const [directoryKey, overlay] of Object.entries(params.directoryOverlayByKey ?? {})) {
    const summary = summaries.get(directoryKey);
    if (summary) applyNavigationDirectoryOverlay(summary, overlay);
  }

  for (const group of params.checkoutGroups ?? []) {
    const key = `directory:${group.preferredPath}`;
    const members = group.paths.flatMap((path) => {
      const member = summaries.get(`directory:${path}`);
      return member ? [member] : [];
    });
    const project = summaries.get(key)!;
    project.label = pathBaseName(group.preferredPath);
    project.checkoutPaths = group.paths;
    project.repositoryKey = group.repositoryKey;
    project.threadKeys = [...new Set(members.flatMap((member) => member.threadKeys))];
    project.needsAttentionCount = members.reduce((count, member) => count + member.needsAttentionCount, 0);
    project.latestUpdatedAt = Math.max(...members.map((member) => member.latestUpdatedAt ?? 0), 0);
    for (const member of members) {
      if (member.key !== key) summaries.delete(member.key);
    }
  }

  return sortDirectoryThreadKeysByCreation(
    collapseWorkspaceSummaries({
      summaries: [...summaries.values()],
      threads: params.threads,
      workspaceRoots: params.workspaceRoots
        ?.map(normalizeComparablePath)
        .filter((root): root is string => Boolean(root)),
    }),
    params.threads,
  ).sort((left, right) => left.label.localeCompare(right.label));
}
