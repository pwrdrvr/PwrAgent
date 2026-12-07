import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { access, lstat, realpath } from "node:fs/promises";
import path from "node:path";
import { IterableMapper } from "@shutterstock/p-map-iterable";
import {
  createGitDirectoryObserver, gitPointerTarget, parseGitDirPointer, parseGitPathPointer, readBoundedGitPointer,
} from "./private/directory-observation";
import { isPackagedBundledGit } from "../bundled-git";
import { hasGitDiscoveryOverrides } from "./private/directory-probe";
import { getSelectedManagedGit } from "../git-command";
import { gitCommandPreference } from "../git-runtime";
import { runPrMetadataFileProbe, type PrMetadataDemand } from "../pr-status/pr-metadata-process";

export const STACK_CHECKOUT_SCAN_LIMITS = { concurrency: 8, maxUnread: 8 };
const observeInventoryCheckout = createGitDirectoryObserver({ navigation: true, requireRegularHead: true });

async function status(file: string) {
  try {
    return await lstat(file);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== "ENOENT" && code !== "ENOTDIR") throw error;
    return null;
  }
}

function hasRelativeConfigRoot(env: NodeJS.ProcessEnv): boolean {
  return [env.HOME, env.XDG_CONFIG_HOME, env.USERPROFILE].some((root) => root !== undefined
    && (!path.isAbsolute(root) || (process.platform === "win32" && !/^(?:[a-z]:|[\\/]{2})/i.test(root))));
}

type CheckoutPathHint = { commonDirs: readonly string[]; missing: boolean };

/**
 * Filesystem evidence can rule out stack demand. It cannot admit a checkout.
 * Keep enclosing .git candidates because Git can skip an invalid directory
 * marker. If we cannot enumerate the candidates, let Git resolve the path.
 */
export function createStackCheckoutHints(demand: PrMetadataDemand, purpose: "read" | "recovery" = "read") {
  const configuredGit = gitCommandPreference(process.env);
  const discoveryOverrides = hasGitDiscoveryOverrides();
  const requiresGitDiscovery = Boolean(configuredGit || discoveryOverrides);
  const hasLoaderOverrides = () => Object.keys(process.env).some((key) => /^(?:DYLD_|LD_|GIT_TEST_)/.test(key));
  // An explicit selection of this package's Git can use the same negative
  // discovery evidence as the default during recovery. A custom executable
  // may redirect even missing paths to a repository with a journal.
  const selectsPackagedGit = () => configuredGit !== undefined && isPackagedBundledGit(configuredGit)
    && gitCommandPreference(process.env) === configuredGit && !hasGitDiscoveryOverrides() && !hasLoaderOverrides();
  const usePackagedDiscoveryHints = process.platform !== "win32" && selectsPackagedGit();
  const usePackagedRecoveryHints = purpose === "recovery" && usePackagedDiscoveryHints;
  const usesBundledRecovery = () => purpose === "recovery" && process.platform !== "win32"
    && (requiresGitDiscovery ? usePackagedRecoveryHints && selectsPackagedGit() : !getSelectedManagedGit())
    && !hasLoaderOverrides();
  // Keep Git-backed checkout facts only while the environment and disk agree.
  const installedGitVersion = configuredGit && !discoveryOverrides && !Object.keys(process.env).some((key) =>
    /^GIT_(?:CONFIG(?:_|$)|TEST_|NAMESPACE$|OBJECT_DIRECTORY$)/i.test(key))
    ? createHash("sha256").update(JSON.stringify([configuredGit, Object.entries(process.env).sort()])).digest("hex")
    : undefined;
  const ancestors = new Map<string, Promise<readonly string[] | undefined>>();
  const paths = new Map<string, Promise<CheckoutPathHint | undefined>>();
  const markerPresence = new Map<string, Promise<boolean>>();

  function possiblyLossyPath(value: string): boolean {
    // Git reads POSIX pointer paths as bytes. A replacement character can
    // represent an invalid UTF-8 byte sequence in a different path.
    return value.includes("\uFFFD");
  }

  async function probe<T>(read: (signal: AbortSignal, heartbeat: () => void) => Promise<T>): Promise<T> {
    const result = await runPrMetadataFileProbe(read, demand);
    if (result === undefined) throw new Error("Stack checkout hint is inconclusive");
    return result;
  }

  function find(directory: string): Promise<readonly string[] | undefined> {
    demand.signal?.throwIfAborted();
    let pending = ancestors.get(directory);
    if (!pending) {
      pending = inspect(directory).catch(() => undefined);
      ancestors.set(directory, pending);
    }
    return pending;
  }

  async function readMarker(directory: string, signal: AbortSignal, heartbeat: () => void): Promise<{ commonDir?: string } | null> {
    // Git can reject an invalid .git directory and discover a repository at
    // the directory itself, including one with an explicit worktree.
    const headEntry = await status(path.join(directory, "HEAD"));
    heartbeat();
    if (headEntry) return null;
    signal.throwIfAborted();
    const marker = path.join(directory, ".git");
    const dotGit = await status(marker);
    heartbeat();
    if (!dotGit) return {};

    let admin = marker;
    if (!dotGit.isDirectory()) {
      if (!dotGit.isFile()) return null;
      signal.throwIfAborted();
      const gitdir = parseGitDirPointer(await readBoundedGitPointer(marker));
      heartbeat();
      if (!gitdir || possiblyLossyPath(gitdir)) return null;
      admin = gitPointerTarget(directory, gitdir);
    }
    signal.throwIfAborted();
    const resolvedAdmin = await realpath(admin);
    heartbeat();
    if (possiblyLossyPath(resolvedAdmin)) return null;
    const commonFile = path.join(resolvedAdmin, "commondir");
    signal.throwIfAborted();
    const commonStatus = await status(commonFile);
    heartbeat();
    if (!commonStatus) return { commonDir: resolvedAdmin };
    signal.throwIfAborted();
    const common = parseGitPathPointer(await readBoundedGitPointer(commonFile));
    heartbeat();
    if (!common || possiblyLossyPath(common)) return null;
    signal.throwIfAborted();
    const commonDir = common === "../.." ? path.dirname(path.dirname(resolvedAdmin)) : await realpath(gitPointerTarget(admin, common));
    heartbeat();
    return possiblyLossyPath(commonDir) ? null : { commonDir };
  }

  async function inspect(directory: string): Promise<readonly string[] | undefined> {
    const marker = await probe((signal, heartbeat) => readMarker(directory, signal, heartbeat));
    if (!marker) return undefined;
    const parent = path.dirname(directory);
    // Finish this directory's budgeted probe before requesting an ancestor.
    const enclosing = parent === directory ? [] : await find(parent);
    return enclosing && marker.commonDir ? [marker.commonDir, ...enclosing] : enclosing;
  }

  async function observePath(cwd: string): Promise<CheckoutPathHint | undefined> {
    if ((requiresGitDiscovery && !installedGitVersion && !usePackagedRecoveryHints) || !path.isAbsolute(cwd)) return undefined;
    try {
      let missing = false;
      const directory = await probe(async (signal, heartbeat) => {
        const info = await lstat(cwd).catch((error: NodeJS.ErrnoException) => {
          missing = error.code === "ENOENT";
          if (!missing && error.code !== "ENOTDIR") throw error;
          return null;
        });
        heartbeat();
        if (!info || (!info.isDirectory() && !info.isSymbolicLink())) return null;
        signal.throwIfAborted();
        const resolved = await realpath(cwd);
        heartbeat();
        if (possiblyLossyPath(resolved)) throw new Error("Unrecognized checkout path");
        if (info.isDirectory()) return resolved;
        signal.throwIfAborted();
        const resolvedInfo = await status(resolved);
        heartbeat();
        return resolvedInfo?.isDirectory() ? resolved : null;
      });
      const possible = directory ? await find(directory) : [];
      demand.signal?.throwIfAborted();
      return possible && { commonDirs: possible, missing };
    } catch {
      demand.signal?.throwIfAborted();
      return undefined;
    }
  }

  function checkoutPathHint(cwd: string): Promise<CheckoutPathHint | undefined> {
    demand.signal?.throwIfAborted();
    let observed = paths.get(cwd);
    if (!observed) {
      observed = observePath(cwd);
      paths.set(cwd, observed);
    }
    return observed;
  }

  async function possibleCommonDirs(cwd: string): Promise<readonly string[] | undefined> {
    return (await checkoutPathHint(cwd))?.commonDirs;
  }

  function hasMarker(commonDir: string, marker = "gh-stack"): Promise<boolean> {
    demand.signal?.throwIfAborted();
    const file = path.join(commonDir, marker);
    let observed = markerPresence.get(file);
    if (!observed) {
      observed = probe(() => status(file)).then(Boolean, () => true);
      markerPresence.set(file, observed);
    }
    return observed;
  }

  function gitEnvironmentVersion(): string | undefined {
    // Nonstandard discovery or runtime settings belong to Git. Do not
    // transfer confirmed checkout or clone evidence across these environments.
    const env = process.env;
    if ((requiresGitDiscovery && !installedGitVersion) || hasRelativeConfigRoot(env)
      || gitCommandPreference(env) !== configuredGit || hasGitDiscoveryOverrides() || Object.keys(env).some((key) =>
      /^GIT_(?:CONFIG(?:_|$)|TEST_|NAMESPACE$|OBJECT_DIRECTORY$)/i.test(key))) return undefined;
    return JSON.stringify([getSelectedManagedGit(), installedGitVersion, env.HOME, env.USERPROFILE, env.XDG_CONFIG_HOME, env.SUDO_UID]);
  }

  return {
    requiresGitDiscovery,
    installedGitVersion,
    gitEnvironmentVersion,
    packagedDiscoveryHintVersion: () => usePackagedDiscoveryHints && selectsPackagedGit() ? gitEnvironmentVersion() : undefined,
    sidebarDiscoveryHintVersion: () => configuredGit !== undefined && !hasLoaderOverrides() ? gitEnvironmentVersion() : undefined,
    recoveryGroupingVersion: () => usesBundledRecovery() ? gitEnvironmentVersion() : undefined,
    async checkoutIdentity(cwd: string) {
      const env = process.env;
      if (!gitEnvironmentVersion()) return undefined;
      const runtime = getSelectedManagedGit();
      return await runPrMetadataFileProbe(async (signal, heartbeat) => {
        const observed = await observeInventoryCheckout(cwd, undefined, signal, undefined, heartbeat);
        if (!observed?.repository || !observed.checkoutRoot || !observed.commonDirectory || !observed.gitDirectory) return undefined;
        signal.throwIfAborted();
        const commonDir = observed.dotGitDirectory ? await realpath(observed.commonDirectory) : observed.commonDirectory;
        if (observed.dotGitDirectory) heartbeat();
        // Git can skip a nested .git directory when either discovery
        // directory is no longer searchable, even if HEAD is unchanged.
        for (const name of ["objects", "refs"]) {
          signal.throwIfAborted();
          await access(path.join(commonDir, name), constants.X_OK);
          heartbeat();
        }
        return {
          root: observed.checkoutRoot,
          commonDir,
          gitDir: observed.gitDirectory,
          physicalDirectory: observed.physicalDirectory,
          commonVersion: JSON.stringify([observed.commonVersion, runtime, env.HOME, env.USERPROFILE, env.XDG_CONFIG_HOME, env.SUDO_UID]),
          registeredWorktree: observed.registeredWorktree === true,
          version: JSON.stringify([observed.relationship, observed.head, observed.registeredWorktree, commonDir, runtime, installedGitVersion,
            env.HOME, env.USERPROFILE, env.XDG_CONFIG_HOME, env.SUDO_UID]),
          localVersion: JSON.stringify([observed.localRelationship ?? observed.relationship, observed.head, observed.registeredWorktree, commonDir, runtime, installedGitVersion,
            env.HOME, env.USERPROFILE, env.XDG_CONFIG_HOME, env.SUDO_UID]),
        };
      }, demand);
    },
    checkoutPathHint,
    possibleCommonDirs,
    hasMarker,
    async markerCandidates(directories: readonly string[], marker = "gh-stack"): Promise<string[]> {
      demand.signal?.throwIfAborted();
      const unique = new Set(directories);
      if (requiresGitDiscovery && !usePackagedRecoveryHints) return [...unique];
      const scan = new IterableMapper(unique, async (cwd) => {
        const commonDirs = await possibleCommonDirs(cwd);
        if (!commonDirs || (usePackagedRecoveryHints && commonDirs.length === 0)) return { cwd, present: true };
        const markers = await Promise.all(commonDirs.map((commonDir) => hasMarker(commonDir, marker)));
        return { cwd, present: markers.some(Boolean) };
      }, STACK_CHECKOUT_SCAN_LIMITS);
      const eligible: string[] = [];
      for await (const { cwd, present } of scan) if (present) eligible.push(cwd);
      demand.signal?.throwIfAborted();
      return usePackagedRecoveryHints && !selectsPackagedGit() ? [...unique] : eligible;
    },
  };
}
