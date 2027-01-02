import os from "node:os";
import path from "node:path";
import dugite from "dugite";
import { createHash } from "node:crypto";
import {
  closeSync,
  existsSync,
  fstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  renameSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { access } from "node:fs/promises";
import { managedGitRoot } from "./managed-git-paths";
import { resolvePwragentRoot } from "./profile";

let packagedResourcesPath: string | undefined;

/** Called before settings or backends start. Environment variables never select
 * a Git distribution: a missing bundle is an installation error, not fallback. */
export function configureBundledGit(resourcesPath?: string): void {
  packagedResourcesPath = resourcesPath;
}

export function bundledGitDirectory(): string {
  return packagedResourcesPath
    ? path.join(packagedResourcesPath, "git")
    : dugite.resolveEmbeddedGitDir();
}

export function bundledGitExecutable(): string {
  return dugite.resolveGitBinary(bundledGitDirectory());
}

export function isPackagedBundledGit(executable: string): boolean {
  // Match the running package's entry point exactly. Other paths can name a
  // wrapper or launch Git with a different installed layout.
  return packagedResourcesPath !== undefined && executable === bundledGitExecutable();
}

export function bundledGitLfsExecutable(): string {
  // The explicit empty override resolves the bundled platform layout, as in
  // bundledGitEnvironment, without writing that environment's system config.
  const helperDirectory = dugite.resolveGitExecPath(bundledGitDirectory(), "");
  return path.join(helperDirectory, process.platform === "win32" ? "git-lfs.exe" : "git-lfs");
}

export async function validateBundledGit(): Promise<string> {
  const executable = bundledGitExecutable();
  // Without this check, Git can search PATH for a missing git-lfs helper and
  // silently execute the installed LFS version instead.
  await Promise.all([
    access(executable),
    access(bundledGitLfsExecutable()),
  ]);
  return executable;
}

/** Keep Git, its helpers, and LFS in one distribution even when launched from
 * another Pwr app or a shell with Git-specific environment overrides. */
export function bundledGitEnvironment(
  source: NodeJS.ProcessEnv,
  options: {
    platform?: NodeJS.Platform;
    /** A downloaded PwrDrvr Git release's payload, in place of the bundle. */
    root?: string;
    /** The operator explicitly selected the bundle's executable by path. */
    explicitPath?: boolean;
    worktreeAdd?: boolean;
  } = {},
): NodeJS.ProcessEnv {
  const platform = options.platform ?? process.platform;
  const clean = { ...source };
  const root = options.root ?? bundledGitDirectory();
  let inheritedPath = "";
  for (const key of Object.keys(clean)) {
    const upper = key.toUpperCase();
    if (upper === "PATH") {
      inheritedPath = clean[key] ?? "";
      delete clean[key];
    } else if (["LOCAL_GIT_DIRECTORY", "GIT_EXEC_PATH", "GIT_TEMPLATE_DIR", "PWRAGENT_GIT_PATH"].includes(upper)) {
      delete clean[key];
    } else if (["PREFIX", "GIT_SSL_CAINFO"].includes(upper) && clean[key] && isPwrAgentGitPath(clean[key]!)) {
      // Inherited from a shell that ran another PwrAgent Git: set again below
      // for this runtime, never left pointing at a release that can go away.
      delete clean[key];
    } else if (upper === "GIT_CONFIG_SYSTEM") {
      const operatorConfig = operatorSystemConfig(root, clean[key]);
      if (operatorConfig) clean[key] = operatorConfig;
      else delete clean[key];
    }
  }
  // An omitted helper override makes Dugite read process.env.GIT_EXEC_PATH
  // again. An explicit empty override resolves the bundled platform layout.
  const helperDirectory = dugite.resolveGitExecPath(root, "");
  const { env } = dugite.setupEnvironment(
    { LOCAL_GIT_DIRECTORY: root, GIT_EXEC_PATH: helperDirectory },
    { ...clean, PATH: inheritedPath },
  );
  // Dugite points Linux Git at the bundle's ssl/cacert.pem only without
  // LOCAL_GIT_DIRECTORY, which is passed above, so restore its fixed path. A
  // set GIT_SSL_CAINFO wins, as in Dugite. A bundle without the file keeps
  // the libcurl default rather than pointing Git at a missing one.
  const caBundle = path.join(root, "ssl", "cacert.pem");
  if (platform === "linux" && !env.GIT_SSL_CAINFO && existsSync(caBundle)) {
    env.GIT_SSL_CAINFO = caBundle;
  }
  const executableDirectory = path.dirname(dugite.resolveGitBinary(root));
  // Git puts its exec path first for subcommands; shells and hooks also need
  // the bundled git/git-lfs before any installed versions in PATH.
  const pathEntries = [executableDirectory, helperDirectory, ...(env.PATH ?? "").split(path.delimiter)];
  if (options.explicitPath && platform !== "win32") {
    // An explicit POSIX selection keeps its native system config. Undo
    // Dugite's fallback so inventory can ask Git for its compiled-in path
    // when the operator hasn't supplied one.
    if (!clean.GIT_CONFIG_SYSTEM) delete env.GIT_CONFIG_SYSTEM;
    env.PATH = [...new Set(pathEntries)].join(path.delimiter);
    return env;
  }
  const keychainHelper = platform === "darwin"
    ? installedKeychainHelper({
      PATH: operatorSearchPath(inheritedPath, { home: clean.HOME }),
      DEVELOPER_DIR: clean.DEVELOPER_DIR,
    })
    : undefined;
  // An operator's own GIT_CONFIG_SYSTEM survived the loop above and Dugite
  // keeps it, so it is included in place of the bundle's. Otherwise Dugite
  // points POSIX Git at the bundle's etc/gitconfig. On Windows, MinGit reads
  // the one inside the bundle that Dugite's build configured.
  const bundleConfig = env.GIT_CONFIG_SYSTEM ?? mingitSystemConfig(root, helperDirectory);
  const systemConfig = bundleConfig
    ? bundledSystemConfig(bundleConfig, {
      keychainHelper,
      // The macOS and Linux bundle is the custom runtime; Windows keeps
      // Dugite's MinGit, which has no checkout.reflink.
      reflink: platform !== "win32",
      parallelWorktreeCheckout: options.worktreeAdd === true && (platform === "darwin" || platform === "linux"),
    })
    : undefined;
  if (systemConfig) env.GIT_CONFIG_SYSTEM = systemConfig;
  if (keychainHelper) {
    // Last, so it only answers names nothing earlier provides: a user-level
    // `credential.helper = osxkeychain` runs `git-credential-osxkeychain`,
    // which Git looks for in its own exec path and then on PATH.
    pathEntries.push(path.dirname(keychainHelper));
  }
  env.PATH = [...new Set(pathEntries)].join(path.delimiter);
  return env;
}

/** Dugite's build writes to etc/gitconfig when MinGit has one there, and to
 * the architecture folder's etc/gitconfig otherwise. */
function mingitSystemConfig(root: string, helperDirectory: string): string | undefined {
  return [
    path.join(root, "etc", "gitconfig"),
    path.join(path.dirname(path.dirname(helperDirectory)), "etc", "gitconfig"),
  ].find((candidate) => existsSync(candidate));
}

/** Inside the bundle or a downloaded PwrDrvr Git release. */
export function isPwrAgentGitPath(value: string): boolean {
  return isInsideDirectory(path.resolve(bundledGitDirectory()), path.resolve(value))
    || isInsideDirectory(path.resolve(managedGitRoot()), path.resolve(value));
}

/** Whether `value` is `directory` itself or something beneath it. */
export function isInsideDirectory(directory: string, value: string): boolean {
  const relative = path.relative(directory, value);
  return relative === ""
    || (relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
}

/** PATH under whichever casing the host uses. Windows environments vary. */
export function searchPathOf(env: NodeJS.ProcessEnv): string {
  const key = Object.keys(env).find((name) => name.toUpperCase() === "PATH");
  return (key ? env[key] : undefined) ?? "";
}

/** Everything launchd hands an app opened from Finder or the Dock. */
const LAUNCHD_PATH = ["/usr/bin", "/bin", "/usr/sbin", "/sbin"];

/** Where an operator installs Git and git-lfs when PATH does not say. */
const INSTALL_DIRECTORIES = ["/opt/homebrew/bin", "/usr/local/bin", ".local/bin", "bin"];

/**
 * The PATH to search for the operator's own Git tooling, which is not the
 * PATH this process runs with.
 *
 * An app opened from Finder or the Dock inherits launchd's PATH and nothing
 * else: /usr/bin:/bin:/usr/sbin:/sbin, with no Homebrew and no ~/.local/bin.
 * A terminal that ran `brew shellenv` has the reverse order. Two macOS
 * behaviors ask what the operator's own shell would find, and under launchd's
 * PATH alone both answer wrongly in the packaged build only:
 *
 * - The keychain helper the bundle borrows. A keychain item stays readable
 *   without an access prompt only for the helper binary that stored it, which
 *   is the one the operator's terminal Git runs. We would find Apple's
 *   instead, or — with no developer tools — none at all, putting every
 *   keychain-backed HTTPS remote back on "terminal prompts disabled".
 * - `installedGitLfs`, which asks whether the operator's own shell can push a
 *   repository the bundle set Git LFS up in. Apple ships no git-lfs, so the
 *   answer is always no and the warning fires for everyone who has one.
 *
 * So a PATH that holds nothing but launchd's directories is repaired: the
 * well-known install directories are searched, and launchd's are searched
 * last. A PATH carrying anything else came from a shell and is used as it
 * stands, which is also what keeps this out of tests that pass a fixture
 * directory.
 *
 * Preferring a Homebrew install the operator does not actually run is the
 * error left, and it is the smaller one. It costs an access prompt, where the
 * reverse costs the feature.
 */
export function operatorSearchPath(
  searchPath: string,
  options: {
    home?: string;
    installDirectories?: readonly string[];
    platform?: NodeJS.Platform;
    /** Entries that can be on PATH without a shell, such as ones PwrAgent added. */
    fromNoShell?: (entry: string) => boolean;
  } = {},
): string {
  const entries = searchPath.split(path.delimiter).filter((entry) => entry.length > 0);
  // A Windows PATH comes from the registry, which already holds what an
  // installer put there.
  if ((options.platform ?? process.platform) === "win32") return searchPath;
  // Anything launchd does not supply came from a shell, which has already
  // searched what the operator installed, in their own order.
  if (entries.some((entry) => !LAUNCHD_PATH.includes(entry) && !options.fromNoShell?.(entry))) {
    return searchPath;
  }
  const home = options.home?.trim() || os.homedir();
  const installed = (options.installDirectories ?? INSTALL_DIRECTORIES)
    .map((entry) => (path.isAbsolute(entry) ? entry : path.join(home, entry)));
  return [...new Set([...installed, ...entries])].join(path.delimiter);
}

/**
 * The git-lfs each search PATH found. A miss is never kept: the warning it
 * raises asks the operator to install Git LFS, and Settings' Re-check has to
 * see that they did. A search is a few stats, and runs once per repository.
 */
const installedLfsBySearch = new Map<string, string>();

/**
 * A Git installation's helper directory, where PwrAgent's Git environment puts
 * the keychain helper it borrows. An operator can carry one too, so it is
 * still searched; it only says nothing about whether a shell built the PATH.
 */
function isGitHelperDirectory(entry: string): boolean {
  return path.basename(entry) === "git-core" && path.basename(path.dirname(entry)) === "libexec";
}

/**
 * The operator's own git-lfs, found by following their PATH exactly as the
 * `command -v git-lfs` test at the top of every Git LFS hook does.
 *
 * PwrAgent's own bundle and downloaded releases are skipped: they join PATH
 * only inside the processes PwrAgent launches, so finding git-lfs there says
 * nothing about whether the
 * operator's own shell can push a repository the bundle set Git LFS up in.
 *
 * Whether a shell built the PATH is judged without the entries PwrAgent's own
 * Git environment adds: the bundle ahead of what it inherited and the
 * borrowed keychain helper's `libexec/git-core` after it. Built from
 * launchd's PATH after a relaunch, that environment otherwise looks like a
 * shell's, and the install directories `operatorSearchPath` restores are
 * never searched.
 */
export function installedGitLfs(env: NodeJS.ProcessEnv): string | undefined {
  const searchPath = operatorSearchPath(searchPathOf(env), {
    home: env.HOME,
    fromNoShell: (entry) => isPwrAgentGitPath(entry) || isGitHelperDirectory(entry),
  });
  const cached = installedLfsBySearch.get(searchPath);
  if (cached && existsSync(cached)) return cached;
  const executable = process.platform === "win32" ? "git-lfs.exe" : "git-lfs";
  let found: string | undefined;
  for (const entry of searchPath.split(path.delimiter)) {
    if (!path.isAbsolute(entry) || isPwrAgentGitPath(entry)) continue;
    const candidate = path.join(entry, executable);
    if (existsSync(candidate)) {
      found = candidate;
      break;
    }
  }
  if (!found) {
    installedLfsBySearch.delete(searchPath);
    return undefined;
  }
  if (installedLfsBySearch.size > 32) installedLfsBySearch.clear();
  installedLfsBySearch.set(searchPath, found);
  return found;
}

const APPLE_GIT_SHIM = "/usr/bin/git";
const KEYCHAIN_HELPER = "git-credential-osxkeychain";
const keychainHelperBySearch = new Map<string, string | undefined>();

/**
 * The macOS keychain credential helper that ships with the Git the operator
 * already runs, found by following their PATH.
 *
 * Dugite's Git has no credential helper at all, and its system config only
 * includes /etc/gitconfig. Homebrew's and Apple's Git both set
 * `credential.helper = osxkeychain` in their *own* system config, so without
 * this every HTTPS remote that authenticated through the keychain stops
 * working under the bundle, and with terminal prompts off there is no
 * fallback. Reusing the installed binary, rather than shipping one, keeps
 * the keychain items it created readable without a new access prompt.
 */
export function installedKeychainHelper(env: {
  PATH?: string;
  DEVELOPER_DIR?: string;
}): string | undefined {
  const searchPath = env.PATH ?? "";
  const key = `${searchPath}\0${env.DEVELOPER_DIR ?? ""}`;
  const cached = keychainHelperBySearch.get(key);
  // The path is versioned (Homebrew's Cellar/git/<version>), and upgrading
  // removes the old keg while the app keeps running.
  if (cached ? existsSync(cached) : keychainHelperBySearch.has(key)) return cached;
  let found: string | undefined;
  for (const entry of searchPath.split(path.delimiter)) {
    if (!path.isAbsolute(entry)) continue;
    const git = realpathOrUndefined(path.join(entry, "git"));
    if (!git) continue;
    // Apple's /usr/bin/git is a shim for the selected developer directory;
    // every other install keeps its helpers in <prefix>/libexec/git-core.
    const gitCore = git === APPLE_GIT_SHIM
      ? path.join(appleDeveloperDirectory(env.DEVELOPER_DIR), "usr", "libexec", "git-core")
      : path.join(path.dirname(path.dirname(git)), "libexec", "git-core");
    const helper = path.join(gitCore, KEYCHAIN_HELPER);
    if (existsSync(helper)) {
      found = helper;
      break;
    }
  }
  if (keychainHelperBySearch.size > 32) keychainHelperBySearch.clear();
  keychainHelperBySearch.set(key, found);
  return found;
}

function appleDeveloperDirectory(developerDir: string | undefined): string {
  if (developerDir?.trim()) return developerDir.trim();
  // What `xcode-select -p` reads, without spawning it on every Git launch.
  for (const link of ["/private/var/select/developer_dir", "/var/db/xcode_select_link"]) {
    try {
      return readlinkSync(link);
    } catch {
      // Try the older location, then the Command Line Tools default.
    }
  }
  return "/Library/Developer/CommandLineTools";
}

function realpathOrUndefined(file: string): string | undefined {
  try {
    return realpathSync(file);
  } catch {
    return undefined;
  }
}

const writtenSystemConfigs = new Set<string>();

/** Where generated system configs live, so an override can drop them. */
export function bundledGitConfigDirectory(): string {
  return path.join(resolvePwragentRoot(), "git");
}

/** First line of every system config PwrAgent generates. */
const GENERATED_CONFIG_MARKER = "# Written by PwrAgent:";

/** The same first line from any Pwr app: PwrGit writes `# Written by PwrGit:`. */
const PWR_GENERATED_CONFIG = /^# Written by Pwr[A-Za-z]+:/;

/**
 * The operator's own system config that an inherited GIT_CONFIG_SYSTEM stands
 * for, or undefined when it names none.
 *
 * Apps set the variable too. Dugite points it at a bundled Git's own
 * etc/gitconfig, and PwrAgent and PwrGit point it at a config they generated
 * (by directory, or by its first line), which includes the system config
 * underneath. A shell in PwrAgent's terminal, a dev profile started from it,
 * and PwrGit all pass theirs on, and PwrAgent applies its own environment to
 * one it already built. A generated config is followed to the file it
 * includes, so the operator's config stays visible however many times it was
 * wrapped. A bundled Git's own config means the operator set none. Neither is
 * included as is, so app defaults and another bundle's config are not
 * stacked beneath ours.
 */
export function operatorSystemConfig(bundleRoot: string, value: string | undefined): string | undefined {
  let file = value ? path.resolve(value) : undefined;
  for (let depth = 0; file && depth < 8; depth += 1) {
    if (isBundledGitSystemConfig(bundleRoot, file)) return undefined;
    const included = generatedConfigInclude(file);
    if (included === null) return file;
    file = included;
  }
  return undefined;
}

/** Our bundle's files, or another Dugite layout's `git/etc/gitconfig`. */
function isBundledGitSystemConfig(bundleRoot: string, file: string): boolean {
  if (isInsideDirectory(path.resolve(bundleRoot), file)) return true;
  // A downloaded release's own config, from an environment built for it.
  if (isInsideDirectory(path.resolve(managedGitRoot()), file)) return true;
  const gitDirectory = path.dirname(path.dirname(file));
  return path.basename(file) === "gitconfig"
    && path.basename(path.dirname(file)) === "etc"
    && path.basename(gitDirectory) === "git"
    && existsSync(path.join(gitDirectory, "libexec", "git-core"));
}

const MAX_CACHED_SYSTEM_CONFIG_FILES = 16;
const systemConfigIncludes = new Map<string, { identity: string; ours: boolean; included: string | undefined | null }>();

function systemConfigIdentity(file: string | number): string | undefined {
  try {
    const stat = typeof file === "number" ? fstatSync(file, { bigint: true }) : statSync(file, { bigint: true });
    if (stat.isFile()) return [stat.dev, stat.ino, stat.mode, stat.size, stat.mtimeNs, stat.ctimeNs].join(":");
  } catch { /* Retry missing or unreadable files on the next lookup. */ }
  return undefined;
}

/**
 * For a config a Pwr app generated, the system config it includes, or
 * undefined when it includes none. Null for any other file.
 */
function generatedConfigInclude(file: string): string | undefined | null {
  const ours = isInsideDirectory(path.resolve(bundledGitConfigDirectory()), file);
  // Many checkouts share this runtime input. Recheck each file in the include
  // chain without rereading its contents while the same file is still present.
  const cached = systemConfigIncludes.get(file);
  if (cached && cached.ours === ours && systemConfigIdentity(file) === cached.identity) return cached.included;
  try {
    const fd = openSync(file, "r");
    try {
      // Stamp the opened file so the answer stays tied to the bytes read if a
      // symlink or directory is replaced while the read is in flight.
      const identity = systemConfigIdentity(fd);
      const included = parseGeneratedConfigInclude(file, readFileSync(fd, "utf8"), ours);
      if (identity && systemConfigIdentity(fd) === identity) {
        if (!cached && systemConfigIncludes.size >= MAX_CACHED_SYSTEM_CONFIG_FILES) {
          systemConfigIncludes.delete(systemConfigIncludes.keys().next().value!);
        }
        systemConfigIncludes.set(file, { identity, ours, included });
      }
      return included;
    } finally {
      closeSync(fd);
    }
  } catch {
    return ours ? undefined : null;
  }
}

function parseGeneratedConfigInclude(file: string, content: string, ours: boolean): string | undefined | null {
  if (!ours && !PWR_GENERATED_CONFIG.test(content)) return null;
  const include = content.lastIndexOf("[include]");
  if (include < 0) return undefined;
  const value = /^\s*path\s*=\s*(.*?)\s*$/m.exec(content.slice(include))?.[1];
  return value ? path.resolve(path.dirname(file), unquoteConfigValue(value)) : undefined;
}

/**
 * The bundle's system config with the defaults an installed Git and Git LFS
 * would have set at system scope:
 *
 * - The LFS filter, exactly as `git lfs install --system` writes it. Dugite
 *   bundles git-lfs but configures no filter, so without this an LFS
 *   repository checks out pointer files unless the operator happened to run
 *   `git lfs install` against their global config. The filter also has
 *   git-lfs install its pre-push hook on first use, so pushes upload objects.
 * - On macOS, the installed keychain credential helper.
 * - On macOS and Linux, `checkout.reflink`, which the custom runtime reads to
 *   share file contents between checkouts. The app enables it here; the
 *   runtime itself sets no default.
 * - For managed worktree adds on macOS and Linux, four checkout workers.
 *
 * System scope, like the installed Git's, so global and repository config
 * still override every default: `lfs install --skip-smudge` keeps pointers,
 * resetting `credential.helper` opts out, and `checkout.reflink = false`
 * turns sharing off. The system config (the bundle's, or the one the
 * operator named in GIT_CONFIG_SYSTEM) is included after the defaults so its
 * own settings win too.
 *
 * Named by content: instances running different app copies write different
 * files instead of rewriting one another's. Returns undefined when the file
 * cannot be written, leaving the bundle's config in place.
 */
function bundledSystemConfig(
  bundleConfig: string,
  defaults: { keychainHelper?: string; reflink: boolean; parallelWorktreeCheckout: boolean },
): string | undefined {
  const { keychainHelper, reflink, parallelWorktreeCheckout } = defaults;
  const content = [
    `${GENERATED_CONFIG_MARKER} defaults for its bundled Git, then the system`,
    "# config it would otherwise read. PwrAgent rewrites this file, so edit your",
    "# global config (git config --global) instead; it overrides everything here.",
    "[filter \"lfs\"]",
    "\tclean = git-lfs clean -- %f",
    "\tsmudge = git-lfs smudge -- %f",
    "\tprocess = git-lfs filter-process",
    "\trequired = true",
    ...(keychainHelper
      ? [
        "[credential]",
        // A shell snippet rather than a bare path, so a path with a space
        // (Xcode-beta.app, a renamed volume) still runs as one word.
        `\thelper = ${quoteConfigValue(`!'${keychainHelper.replaceAll("'", "'\\''")}'`)}`,
      ]
      : []),
    ...(reflink ? ["[checkout]", "\treflink = true"] : []),
    // Every reflink worker loads the full donor index.
    ...(parallelWorktreeCheckout ? ["[checkout]", "\tworkers = 4"] : []),
    "[include]",
    `\tpath = ${quoteConfigValue(bundleConfig)}`,
    "",
  ].join("\n");
  const hash = createHash("sha256").update(content).digest("hex").slice(0, 16);
  const file = path.join(bundledGitConfigDirectory(), `gitconfig-${hash}`);
  if (writtenSystemConfigs.has(file)) return file;
  try {
    if (!existsSync(file) || readFileSync(file, "utf8") !== content) {
      mkdirSync(path.dirname(file), { recursive: true });
      // Another instance may be reading it: never expose a partial file.
      const temporary = `${file}.${process.pid}.tmp`;
      writeFileSync(temporary, content);
      renameSync(temporary, file);
    }
  } catch {
    return undefined;
  }
  writtenSystemConfigs.add(file);
  return file;
}

function quoteConfigValue(value: string): string {
  return `"${value.replaceAll("\\", "\\\\").replaceAll("\"", "\\\"")}"`;
}

function unquoteConfigValue(value: string): string {
  if (!value.startsWith("\"") || !value.endsWith("\"") || value.length < 2) return value;
  return value.slice(1, -1).replace(/\\(["\\])/g, "$1");
}
