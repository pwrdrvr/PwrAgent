import { constants, type Stats } from "node:fs";
import { lstat, open, realpath, type FileHandle } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { resolvePwragentRoot } from "./profile";

export type HostPathFlavor = "posix" | "win32";

export type HostPathSafetyOptions = {
  /** Path flavor to evaluate; defaults to the host platform. */
  platform?: HostPathFlavor;
  /**
   * Explicitly approved thread/project roots. A UNC network share or WSL UNC
   * path is permitted only when it is lexically inside an approved root on the
   * same share or WSL distro, checked before touching the OS.
   */
  approvedRoots?: readonly string[];
  /**
   * Exempt PwrAgent's designated profile image/asset subdirectories under
   * `profiles/<name>/state/` from the PwrAgent internal-state block.
   */
  allowProfileAssetSubdirectories?: boolean;
  env?: NodeJS.ProcessEnv;
  homeDir?: string;
  /**
   * Canonicalized (`realpath`) PwrAgent roots for post-`realpath` checks on
   * platforms where the configured root crosses a symlink (e.g. macOS `/var`
   * -> `/private/var`).
   */
  canonicalPwragentRoots?: readonly string[];
};

export type HostPathRejectionReason =
  | "invalid-path"
  | "device-namespace"
  | "windows-reserved-device"
  | "windows-alternate-data-stream"
  | "network-share"
  | "wsl-unc-unapproved"
  | "posix-virtual-path"
  | "pwragent-internal";

export type HostPathCheckResult =
  | { ok: true }
  | { ok: false; reason: HostPathRejectionReason; message: string };

export type WslUncPathInfo = {
  host: string;
  distro: string;
  linuxPath: string;
  /** True when `..` segments tried to escape above the distro root. */
  escapedRoot: boolean;
};

export type NetworkUncPathInfo = {
  server: string;
  share: string;
  relativeSegments: string[];
  /** True when `..` segments tried to escape above the share root. */
  escapedRoot: boolean;
};

/**
 * Safe open flags for untrusted/automatic file reads:
 * - `O_RDONLY`: never mutate or create.
 * - `O_NOFOLLOW`: reject a final-component symlink swapped in after `realpath`.
 * - `O_NONBLOCK`: prevent FIFOs/named pipes/devices from hanging before `fstat`.
 */
export const SAFE_READ_OPEN_FLAGS =
  constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);

const READ_CHUNK_BYTES = 1024 * 1024;
const EOF_PROBE_BYTES = 4096;

/**
 * Designated profile asset/image subdirectories under
 * `~/.pwragent/profiles/<name>/state/`. Everything else under `state/`
 * (SQLite DB/WAL/SHM, `headless-secret.key`, `headless/`, `acp-rollouts/`,
 * `messaging-connections/`, `diagnostics/`, `agent-memory/`, etc.) is
 * PwrAgent internal state.
 */
export const ALLOWED_PWRAGENT_PROFILE_ASSET_SUBDIRS = new Set([
  "thread-images",
  "thread-assets",
  "image-inputs",
  "turn-input-attachments",
  "attachment-staging",
  "federation-turn-inputs",
]);

const WINDOWS_RESERVED_DEVICE_STEM =
  /^(?:con|prn|aux|nul|conin\$|conout\$|clock\$|com[0-9\u00B9\u00B2\u00B3]|lpt[0-9\u00B9\u00B2\u00B3])$/i;

const POSIX_VIRTUAL_ROOTS = new Set(["dev", "proc", "sys"]);

export class SafeFileReadError extends Error {
  constructor(
    readonly code: "not-regular-file" | "too-large" | "too-small",
    message: string,
  ) {
    super(message);
    this.name = "SafeFileReadError";
  }
}

function defaultHostPathFlavor(): HostPathFlavor {
  return process.platform === "win32" ? "win32" : "posix";
}

function pathApiForFlavor(flavor: HostPathFlavor) {
  return flavor === "win32" ? path.win32 : path.posix;
}

/**
 * Windows device-namespace paths (`\\?\...`, `\\.\...` and slash variants).
 * These bypass normal Win32 path normalization and can name raw volumes,
 * devices, pipes, or UNC shares (`\\?\UNC\...`).
 */
export function isWindowsDeviceNamespacePath(
  filePath: string,
  _platform: HostPathFlavor = defaultHostPathFlavor(),
): boolean {
  return /^[\\/]{2}[?.](?:[\\/]|$)/.test(filePath);
}

/**
 * Parse a WSL UNC path (`\\wsl.localhost\<distro>\...` or `\\wsl$\<distro>\...`,
 * including forward/mixed slashes). Returns `undefined` if not a WSL UNC path.
 */
export function parseWslUncPath(filePath: string): WslUncPathInfo | undefined {
  const match = /^[\\/]{2}(wsl\.localhost|wsl\$)[\\/]([^\\/]+)(?:([\\/].*))?$/i.exec(filePath);
  if (!match) {
    return undefined;
  }
  const host = match[1]!;
  const distro = match[2]!;
  const rawTail = (match[3] ?? "/").replace(/\\/g, "/");
  const { segments, escapedRoot } = collapseRelativeSegments(rawTail.split("/"));
  return {
    host,
    distro,
    linuxPath: `/${segments.join("/")}`,
    escapedRoot,
  };
}

/** True for any WSL UNC prefix, including bare `\\wsl.localhost` or `\\wsl$`. */
export function isWslUncPrefix(filePath: string): boolean {
  return /^[\\/]{2}(?:wsl\.localhost|wsl\$)(?:[\\/]|$)/i.test(filePath);
}

/**
 * Parse a non-WSL UNC network share path (`\\server\share\...` or `//server/share/...`).
 * Excludes device namespaces and WSL UNC paths.
 */
export function parseNetworkUncPath(
  filePath: string,
  platform: HostPathFlavor = defaultHostPathFlavor(),
): NetworkUncPathInfo | undefined {
  if (isWindowsDeviceNamespacePath(filePath, platform) || isWslUncPrefix(filePath)) {
    return undefined;
  }
  const looksLikeUnc = platform === "win32"
    ? /^[\\/]{2}/.test(filePath)
    : /^\\\\/.test(filePath) || /^\/\/(?!\/)/.test(filePath);
  if (!looksLikeUnc) {
    return undefined;
  }
  const normalized = filePath.replace(/\//g, "\\");
  const match = /^\\\\([^\\]+)\\([^\\]+)(?:\\(.*))?$/.exec(normalized);
  if (!match) {
    return undefined;
  }
  const server = match[1]!;
  const share = match[2]!;
  const rawTail = match[3] ?? "";
  const { segments, escapedRoot } = collapseRelativeSegments(rawTail.split("\\"));
  return {
    server,
    share,
    relativeSegments: segments,
    escapedRoot,
  };
}

export function isNetworkUncPrefix(
  filePath: string,
  platform: HostPathFlavor = defaultHostPathFlavor(),
): boolean {
  if (isWindowsDeviceNamespacePath(filePath, platform) || isWslUncPrefix(filePath)) {
    return false;
  }
  return platform === "win32"
    ? /^[\\/]{2}/.test(filePath)
    : /^\\\\/.test(filePath) || /^\/\/(?!\/)/.test(filePath);
}

function collapseRelativeSegments(rawSegments: readonly string[]): {
  segments: string[];
  escapedRoot: boolean;
} {
  const segments: string[] = [];
  let escapedRoot = false;
  for (const segment of rawSegments) {
    if (!segment || segment === ".") {
      continue;
    }
    if (segment === "..") {
      if (segments.length === 0) {
        escapedRoot = true;
      } else {
        segments.pop();
      }
      continue;
    }
    segments.push(segment);
  }
  return { segments, escapedRoot };
}

function splitWindowsNonRootSegments(filePath: string): string[] {
  const normalized = filePath.replace(/\//g, "\\");
  // Strip UNC prefix `\\server\share\` (or `\\wsl.localhost\distro\`) so
  // server/share names are not confused with local filenames.
  if (normalized.startsWith("\\\\")) {
    const parts = normalized.slice(2).split("\\");
    return parts.slice(2).filter(Boolean);
  }
  // Strip leading drive root `C:\` (only when followed by a separator or end).
  const driveRoot = /^[A-Za-z]:(?:\\|$)/.exec(normalized);
  if (driveRoot) {
    return normalized.slice(driveRoot[0].length).split("\\").filter(Boolean);
  }
  return normalized.split("\\").filter(Boolean);
}

/**
 * True if any path segment contains an NTFS Alternate Data Stream (`:stream`)
 * or a drive-relative colon after the root prefix.
 */
export function hasWindowsAlternateDataStream(
  filePath: string,
  platform: HostPathFlavor = defaultHostPathFlavor(),
): boolean {
  if (platform !== "win32") {
    return false;
  }
  // Drive-relative paths like `C:file.png` have no separator after `:`.
  if (/^[A-Za-z]:[^\\/]/.test(filePath)) {
    return true;
  }
  const normalized = filePath.replace(/\//g, "\\");
  // No valid Windows UNC path contains `:` anywhere after the leading `\\`
  // (including server or share names like `\\server\share:ads\file.png`).
  if (normalized.startsWith("\\\\")) {
    return normalized.slice(2).includes(":");
  }
  return splitWindowsNonRootSegments(filePath).some((segment) => segment.includes(":"));
}

/**
 * True if any non-root segment names a Windows reserved DOS device
 * (`CON`, `PRN`, `AUX`, `NUL`, `CONIN$`, `CONOUT$`, `CLOCK$`, `COM0`-`COM9` +
 * superscripts, `LPT0`-`LPT9` + superscripts), including with extensions,
 * trailing spaces/dots, or alternate data streams.
 */
export function isWindowsReservedDevicePath(
  filePath: string,
  platform: HostPathFlavor = defaultHostPathFlavor(),
): boolean {
  if (platform !== "win32") {
    return false;
  }
  for (const segment of splitWindowsNonRootSegments(filePath)) {
    const stripped = segment.replace(/[. ]+$/, "");
    const stem = (stripped.split(/[.:]/, 1)[0] ?? "").replace(/ +$/, "");
    if (WINDOWS_RESERVED_DEVICE_STEM.test(stem)) {
      return true;
    }
  }
  return false;
}

/**
 * True for POSIX device and kernel/virtual filesystem paths (`/dev/...`
 * including `/dev/fd/...`, `/proc/...`, `/sys/...`). Matched case-insensitively
 * on the top-level root segment so macOS case-insensitive APFS (`/DEV/fd/3`)
 * cannot bypass the guard.
 */
export function isPosixVirtualPath(
  filePath: string,
  platform: HostPathFlavor = defaultHostPathFlavor(),
): boolean {
  if (platform !== "posix" || !filePath.startsWith("/")) {
    return false;
  }
  const normalized = path.posix.normalize(filePath);
  const firstSegment = normalized.slice(1).split("/", 1)[0]?.toLowerCase();
  return Boolean(firstSegment && POSIX_VIRTUAL_ROOTS.has(firstSegment));
}

function isLinuxVirtualPath(linuxPath: string): boolean {
  const normalized = path.posix.normalize(linuxPath);
  const firstSegment = normalized.slice(1).split("/", 1)[0]?.toLowerCase();
  return Boolean(firstSegment && POSIX_VIRTUAL_ROOTS.has(firstSegment));
}

function isApprovedWslPath(
  candidate: WslUncPathInfo,
  approvedRoots: readonly string[] | undefined,
): boolean {
  if (!approvedRoots?.length || candidate.escapedRoot) {
    return false;
  }
  const targetDistro = candidate.distro.toLowerCase();
  const targetLinux = candidate.linuxPath;
  for (const root of approvedRoots) {
    const trimmed = root.trim();
    if (!trimmed) continue;
    const parsedRoot = parseWslUncPath(trimmed);
    if (!parsedRoot || parsedRoot.escapedRoot) continue;
    if (parsedRoot.distro.toLowerCase() !== targetDistro) continue;
    const rootLinux = parsedRoot.linuxPath;
    if (
      rootLinux === "/"
      || targetLinux === rootLinux
      || targetLinux.startsWith(`${rootLinux}/`)
    ) {
      return true;
    }
  }
  return false;
}

function isApprovedNetworkUncPath(
  candidate: NetworkUncPathInfo,
  approvedRoots: readonly string[] | undefined,
  platform: HostPathFlavor,
): boolean {
  if (!approvedRoots?.length || candidate.escapedRoot) {
    return false;
  }
  const targetServer = candidate.server.toLowerCase();
  const targetShare = candidate.share.toLowerCase();
  const targetSegments = candidate.relativeSegments.map((segment) => segment.toLowerCase());
  for (const root of approvedRoots) {
    const trimmed = root.trim();
    if (!trimmed) continue;
    const parsedRoot = parseNetworkUncPath(trimmed, platform);
    if (!parsedRoot || parsedRoot.escapedRoot) continue;
    if (
      parsedRoot.server.toLowerCase() !== targetServer
      || parsedRoot.share.toLowerCase() !== targetShare
    ) {
      continue;
    }
    const rootSegments = parsedRoot.relativeSegments.map((segment) => segment.toLowerCase());
    if (targetSegments.length < rootSegments.length) {
      continue;
    }
    let matches = true;
    for (let index = 0; index < rootSegments.length; index += 1) {
      if (targetSegments[index] !== rootSegments[index]) {
        matches = false;
        break;
      }
    }
    if (matches) {
      return true;
    }
  }
  return false;
}

function unwrapFileUrlForSafetyCheck(
  candidate: string,
  platform: HostPathFlavor,
): { path: string } | { invalid: true } | undefined {
  if (!/^file:/i.test(candidate)) {
    return undefined;
  }
  // `file://?/...` would otherwise be parsed by WHATWG URL as `pathname: "/"`
  // with `search: "?/..."`, hiding a Windows device-namespace prefix.
  if (/^file:[\\/]{2}[?.](?:[\\/]|$)/i.test(candidate)) {
    return { path: candidate.replace(/^file:/i, "").replace(/\//g, "\\") };
  }
  let parsed: URL;
  try {
    parsed = new URL(candidate);
  } catch {
    return { invalid: true };
  }
  if (parsed.protocol !== "file:") {
    return { invalid: true };
  }
  let decodedPathname: string;
  try {
    decodedPathname = decodeURIComponent(parsed.pathname);
  } catch {
    return { invalid: true };
  }
  if (decodedPathname.includes("\0")) {
    return { invalid: true };
  }
  const host = parsed.hostname;
  if (host && host.toLowerCase() !== "localhost") {
    return { path: `\\\\${host}${decodedPathname.replace(/\//g, "\\")}` };
  }
  if (platform === "win32") {
    // `file:///C:/foo` -> `C:\foo`
    const stripped = /^\/[A-Za-z]:(?:\/|$)/.test(decodedPathname)
      ? decodedPathname.slice(1)
      : decodedPathname;
    return { path: stripped.replace(/\//g, "\\") };
  }
  return { path: decodedPathname };
}

function resolvePwragentRootsForFlavor(
  platform: HostPathFlavor,
  options?: Pick<HostPathSafetyOptions, "env" | "homeDir" | "canonicalPwragentRoots">,
): string[] {
  const pathApi = pathApiForFlavor(platform);
  const env = options?.env ?? process.env;
  const homeDir = options?.homeDir ?? os.homedir();
  const roots = new Set<string>();
  const addRoot = (candidate: string | undefined): void => {
    const trimmed = candidate?.trim();
    if (!trimmed) return;
    roots.add(pathApi.normalize(trimmed));
  };

  const envHome = env.PWRAGENT_HOME?.trim();
  if (envHome) {
    addRoot(pathApi.isAbsolute(envHome) ? envHome : pathApi.resolve(envHome));
  }
  if (homeDir) {
    addRoot(pathApi.join(homeDir, ".pwragent"));
  }
  if (platform === defaultHostPathFlavor()) {
    addRoot(resolvePwragentRoot({ env, homeDir }));
    addRoot(resolvePwragentRoot({ env: {}, homeDir }));
  }
  for (const canonical of options?.canonicalPwragentRoots ?? []) {
    addRoot(canonical);
  }
  return [...roots];
}

function stripWindowsTrailingDotsAndSpaces(filePath: string, platform: HostPathFlavor): string {
  if (platform !== "win32") {
    return filePath;
  }
  // Win32/NTFS strips trailing dots and spaces from every path component
  // (`C:\Users\alice\.pwragent.\profiles\...` -> `.pwragent`). Canonicalize
  // segments before matching against protected roots so trailing dots/spaces
  // cannot evade internal-path checks.
  return filePath
    .split("\\")
    .map((segment) => (segment === "." || segment === ".." ? segment : segment.replace(/[. ]+$/, "")))
    .join("\\");
}

function relativeSegmentsInsideRoot(
  targetPath: string,
  rootPath: string,
  platform: HostPathFlavor,
  options?: { stripWin32Trailing?: boolean },
): string[] | undefined {
  const pathApi = pathApiForFlavor(platform);
  const rawNormalizedTarget = pathApi.normalize(targetPath);
  const normalizedTarget = options?.stripWin32Trailing
    ? stripWindowsTrailingDotsAndSpaces(rawNormalizedTarget, platform)
    : rawNormalizedTarget;
  const normalizedRoot = pathApi.normalize(rootPath);
  // Compare case-insensitively on Windows (and macOS case-insensitive APFS
  // for root prefix checks; exact case match works on Linux too).
  const caseInsensitive = platform === "win32" || process.platform === "darwin";
  const compareTarget = caseInsensitive ? normalizedTarget.toLowerCase() : normalizedTarget;
  const compareRoot = caseInsensitive ? normalizedRoot.toLowerCase() : normalizedRoot;
  const relative = pathApi.relative(compareRoot, compareTarget);
  if (relative === "") {
    return [];
  }
  if (
    relative === ".."
    || relative.startsWith(`..${pathApi.sep}`)
    || pathApi.isAbsolute(relative)
  ) {
    return undefined;
  }
  return relative.split(pathApi.sep).filter(Boolean);
}

function isAllowedPwragentRelativeSegments(
  segments: readonly string[],
  allowProfileAssetSubdirectories: boolean,
): boolean {
  if (segments.length === 0) {
    return false;
  }
  const s0 = segments[0]!.toLowerCase();
  // User Git worktrees (`~/.pwragent/worktrees/<id>/...`) and scratch projects
  // (`~/.pwragent/projects/<name>/...`) are operator workspaces, not internal
  // state. Reject dot-prefixed entries directly under `worktrees/` or
  // `projects/` so internal metadata dotfiles remain blocked.
  if ((s0 === "worktrees" || s0 === "projects") && segments.length >= 2) {
    return !segments[1]!.startsWith(".");
  }
  if (s0 === "profiles" && segments.length >= 4) {
    const profileName = segments[1]!;
    const s2 = segments[2]!.toLowerCase();
    if (!profileName || profileName.startsWith(".")) {
      return false;
    }
    if (s2 === "worktrees" || s2 === "projects") {
      return !segments[3]!.startsWith(".");
    }
    if (allowProfileAssetSubdirectories && s2 === "state" && segments.length >= 5) {
      const s3 = segments[3]!.toLowerCase();
      return ALLOWED_PWRAGENT_PROFILE_ASSET_SUBDIRS.has(s3);
    }
  }
  return false;
}

/**
 * True if `filePath` is inside a PwrAgent profile's designated image/asset
 * directory (`profiles/<profile>/state/<allowed-subdir>/...`). Used to tighten
 * built-in transcript image roots instead of allowing the entire `profiles/`
 * tree.
 */
export function isAllowedPwrAgentProfileImagePath(
  filePath: string,
  options?: Pick<HostPathSafetyOptions, "platform" | "env" | "homeDir" | "canonicalPwragentRoots">,
): boolean {
  const platform = options?.platform ?? defaultHostPathFlavor();
  const roots = resolvePwragentRootsForFlavor(platform, options);
  for (const root of roots) {
    const segments = relativeSegmentsInsideRoot(filePath, root, platform);
    if (!segments || segments.length < 5) {
      continue;
    }
    const s0 = segments[0]!.toLowerCase();
    const profileName = segments[1]!;
    const s2 = segments[2]!.toLowerCase();
    const s3 = segments[3]!.toLowerCase();
    if (
      s0 === "profiles"
      && profileName.length > 0
      && !profileName.startsWith(".")
      && s2 === "state"
      && ALLOWED_PWRAGENT_PROFILE_ASSET_SUBDIRS.has(s3)
    ) {
      return true;
    }
  }
  return false;
}

const PWRAGENT_STRUCTURAL_INTERNAL_ENTRIES = new Set([
  ".bootstrap",
  "agents",
  "cache",
  "config.toml",
  "git",
  "host-id",
  "keybindings.json",
  "profiles.toml",
  "rbac-policy.json",
  "runtime",
  "runtimes",
  "state",
]);

const PWRAGENT_INTERNAL_FILE_EXTENSION = /\.(?:db|db-wal|db-shm|sqlite|sqlite3|key|sock)$/i;

function isStructuralPwragentInternalTail(
  tail: readonly string[],
  allowProfileAssetSubdirectories: boolean,
  platform: HostPathFlavor,
): boolean {
  if (tail.length === 0) {
    return true;
  }
  const rawFirst = tail[0]!;
  const normalizedFirst = (
    platform === "win32" ? rawFirst.replace(/[. ]+$/, "") : rawFirst
  ).toLowerCase();
  if (normalizedFirst === "profiles") {
    return !isAllowedPwragentRelativeSegments(tail, allowProfileAssetSubdirectories);
  }
  if (normalizedFirst === "worktrees" || normalizedFirst === "projects") {
    return !isAllowedPwragentRelativeSegments(tail, allowProfileAssetSubdirectories);
  }
  return (
    PWRAGENT_STRUCTURAL_INTERNAL_ENTRIES.has(normalizedFirst)
    || PWRAGENT_INTERNAL_FILE_EXTENSION.test(normalizedFirst)
  );
}

/**
 * True if `filePath` points to PwrAgent internal state, SQLite DB/WAL/SHM,
 * secrets/keys/vaults, or config files under `~/.pwragent/` (or `PWRAGENT_HOME`).
 * User worktrees (`worktrees/...`, `profiles/<name>/worktrees/...`), scratch
 * projects (`projects/...`, `profiles/<name>/projects/...`), and repo-local
 * `.pwragent/` documents (such as `.pwragent/FACTORY.md` and
 * `.pwragent/workflows/<name>.md` outside the PwrAgent home root) are allowed.
 */
export function isPwrAgentInternalPath(
  filePath: string,
  options?: HostPathSafetyOptions,
): boolean {
  const platform = options?.platform ?? defaultHostPathFlavor();
  const allowAssets = options?.allowProfileAssetSubdirectories === true;
  const roots = resolvePwragentRootsForFlavor(platform, options);

  for (const root of roots) {
    const segments = relativeSegmentsInsideRoot(filePath, root, platform, {
      stripWin32Trailing: true,
    });
    if (segments !== undefined) {
      // Also check raw (unstripped) segments so trailing dots/spaces on
      // `profiles.` or `worktrees.` cannot be used to match an exemption.
      const rawSegments = relativeSegmentsInsideRoot(filePath, root, platform);
      if (!rawSegments || !isAllowedPwragentRelativeSegments(rawSegments, allowAssets)) {
        return true;
      }
    }
  }

  // Structural fallback for another user's `.pwragent`, a symlinked home
  // before `realpath`, or a WSL Linux home `.pwragent`. Scope strictly to
  // PwrAgent home-root internal entries so repo-local `.pwragent/FACTORY.md`
  // and `.pwragent/workflows/<name>.md` remain readable.
  const pathApi = pathApiForFlavor(platform);
  const normalized = pathApi.normalize(filePath);
  const parts = normalized.split(/[\\/]/).filter(Boolean);
  for (let index = 0; index < parts.length; index += 1) {
    const segment = platform === "win32"
      ? parts[index]!.replace(/[. ]+$/, "").toLowerCase()
      : parts[index]!.toLowerCase();
    if (segment !== ".pwragent") {
      continue;
    }
    // Fail closed if `.pwragent` itself carried trailing dots/spaces on Win32.
    if (platform === "win32" && parts[index]!.toLowerCase() !== ".pwragent") {
      return true;
    }
    const tail = parts.slice(index + 1);
    if (isStructuralPwragentInternalTail(tail, allowAssets, platform)) {
      return true;
    }
  }

  return false;
}

/**
 * Resolve the canonical (`realpath`) paths for configured PwrAgent roots so
 * post-`realpath` checks match even when the root crosses an OS symlink.
 */
export async function resolveCanonicalPwragentRoots(options?: {
  env?: NodeJS.ProcessEnv;
  homeDir?: string;
}): Promise<string[]> {
  const candidates = new Set<string>([
    resolvePwragentRoot({ env: options?.env, homeDir: options?.homeDir }),
    resolvePwragentRoot({ env: {}, homeDir: options?.homeDir }),
  ]);
  const resolved = new Set<string>();
  for (const root of candidates) {
    resolved.add(root);
    const canonical = await realpath(root).catch(() => undefined);
    if (canonical) {
      resolved.add(canonical);
    }
  }
  return [...resolved];
}

/**
 * Pre-filesystem-touch and post-`realpath` host path safety guard.
 *
 * Rejects dangerous paths BEFORE any `realpath`, `stat`, or `open`:
 * - NUL bytes / malformed `file:` URLs
 * - Windows device namespaces (`\\?\`, `\\.\`)
 * - WSL UNC paths (`\\wsl.localhost\...`, `\\wsl$\...`) unless inside an
 *   explicitly approved root on the same WSL distro (and not `/dev`, `/proc`, `/sys`)
 * - Network / UNC share paths (`\\server\share`, `//server/share`, `file://host/share`)
 *   unless inside an explicitly approved root on the same share
 * - Windows reserved device names (`CON`, `PRN`, `AUX`, `NUL`, `CONIN$`,
 *   `CONOUT$`, `CLOCK$`, `COM0`-`COM9` + superscripts, `LPT0`-`LPT9` + superscripts)
 *   including with extensions, trailing spaces/dots, and NTFS ADS (`:stream`)
 * - POSIX virtual/device paths (`/dev/...`, `/proc/...`, `/sys/...`)
 * - PwrAgent internal state, SQLite DBs, secrets/keys, and config files
 */
export function checkHostFilePathSafety(
  candidatePath: string,
  options: HostPathSafetyOptions = {},
): HostPathCheckResult {
  const platform = options.platform ?? defaultHostPathFlavor();
  if (typeof candidatePath !== "string" || !candidatePath.trim() || candidatePath.includes("\0")) {
    return { ok: false, reason: "invalid-path", message: "Path is empty or contains invalid characters." };
  }

  let effectivePath = candidatePath.trim();
  const unwrapped = unwrapFileUrlForSafetyCheck(effectivePath, platform);
  if (unwrapped) {
    if ("invalid" in unwrapped) {
      return { ok: false, reason: "invalid-path", message: "Malformed file URL." };
    }
    effectivePath = unwrapped.path;
  }

  if (isWindowsDeviceNamespacePath(effectivePath, platform)) {
    return {
      ok: false,
      reason: "device-namespace",
      message: "Windows device-namespace paths are not allowed.",
    };
  }

  if (isWslUncPrefix(effectivePath)) {
    const parsedWsl = parseWslUncPath(effectivePath);
    if (!parsedWsl || parsedWsl.escapedRoot) {
      return {
        ok: false,
        reason: "wsl-unc-unapproved",
        message: "WSL paths require an approved workspace root in the same distribution.",
      };
    }
    if (isLinuxVirtualPath(parsedWsl.linuxPath)) {
      return {
        ok: false,
        reason: "posix-virtual-path",
        message: "Virtual filesystem and device paths are not allowed.",
      };
    }
    if (!isApprovedWslPath(parsedWsl, options.approvedRoots)) {
      return {
        ok: false,
        reason: "wsl-unc-unapproved",
        message: "WSL paths outside approved workspace roots are not allowed.",
      };
    }
  } else if (isNetworkUncPrefix(effectivePath, platform)) {
    const parsedUnc = parseNetworkUncPath(effectivePath, platform);
    if (!parsedUnc || parsedUnc.escapedRoot || !isApprovedNetworkUncPath(parsedUnc, options.approvedRoots, platform)) {
      return {
        ok: false,
        reason: "network-share",
        message: "Network share paths outside approved workspace roots are not allowed.",
      };
    }
  }

  if (hasWindowsAlternateDataStream(effectivePath, platform)) {
    return {
      ok: false,
      reason: "windows-alternate-data-stream",
      message: "Windows alternate data stream paths are not allowed.",
    };
  }

  if (isWindowsReservedDevicePath(effectivePath, platform)) {
    return {
      ok: false,
      reason: "windows-reserved-device",
      message: "Windows reserved device names are not allowed.",
    };
  }

  if (isPosixVirtualPath(effectivePath, platform)) {
    return {
      ok: false,
      reason: "posix-virtual-path",
      message: "Virtual filesystem and device paths are not allowed.",
    };
  }

  if (isPwrAgentInternalPath(effectivePath, { ...options, platform })) {
    return {
      ok: false,
      reason: "pwragent-internal",
      message: "PwrAgent internal state and configuration files cannot be read here.",
    };
  }

  return { ok: true };
}

/**
 * Open a regular file safely without following a swapped final symlink or
 * blocking on FIFOs/devices. Always closes the handle if `fstat` rejects it.
 */
export async function openSafeRegularFile(
  filePath: string,
): Promise<{ handle: FileHandle; stats: Stats }> {
  // Windows does not provide `O_NOFOLLOW`, so `open()` would follow a final
  // symlink. Check `lstat` before opening and compare file identity afterward.
  let preOpenLinkInfo: Stats | undefined;
  if (!constants.O_NOFOLLOW) {
    preOpenLinkInfo = await lstat(filePath);
    if (preOpenLinkInfo.isSymbolicLink() || !preOpenLinkInfo.isFile()) {
      throw new SafeFileReadError("not-regular-file", "Path is not a regular file.");
    }
  }
  let handle: FileHandle;
  try {
    handle = await open(filePath, SAFE_READ_OPEN_FLAGS);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    if (code === "EISDIR") {
      throw new SafeFileReadError("not-regular-file", "Path is not a regular file.");
    }
    // Windows rejects `open()` on directories with EPERM/EACCES rather than EISDIR.
    if (code === "EPERM" || code === "EACCES") {
      const info = await lstat(filePath).catch(() => undefined);
      if (info && !info.isFile()) {
        throw new SafeFileReadError("not-regular-file", "Path is not a regular file.");
      }
    }
    throw error;
  }
  try {
    const stats = await handle.stat();
    if (!stats.isFile()) {
      throw new SafeFileReadError("not-regular-file", "Path is not a regular file.");
    }
    if (
      preOpenLinkInfo
      && preOpenLinkInfo.ino !== 0
      && stats.ino !== 0
      && (preOpenLinkInfo.dev !== stats.dev || preOpenLinkInfo.ino !== stats.ino)
    ) {
      throw new SafeFileReadError("not-regular-file", "File changed while opening.");
    }
    return { handle, stats };
  } catch (error) {
    await handle.close().catch(() => undefined);
    throw error;
  }
}

/**
 * Read up to `maxBytes` from the start of a regular file without following a
 * final symlink or hanging on FIFOs/devices.
 */
export async function readSafeRegularFilePrefix(
  filePath: string,
  maxBytes: number,
): Promise<{ bytes: Buffer; stats: Stats }> {
  const { handle, stats } = await openSafeRegularFile(filePath);
  try {
    const length = Math.max(0, Math.min(maxBytes, stats.size > 0 ? stats.size : maxBytes));
    const buffer = Buffer.allocUnsafe(length);
    let offset = 0;
    while (offset < length) {
      const { bytesRead } = await handle.read(buffer, offset, length - offset, offset);
      if (bytesRead === 0) break;
      offset += bytesRead;
    }
    return { bytes: buffer.subarray(0, offset), stats };
  } finally {
    await handle.close().catch(() => undefined);
  }
}

/**
 * Read a complete regular file safely with bounded memory and no TOCTOU
 * symlink/FIFO hazards. Enforces `maxBytes` during streaming reads rather than
 * trusting `stat.size` alone.
 */
export async function readSafeRegularFileBounded(
  filePath: string,
  options: { maxBytes: number; minBytes?: number },
): Promise<{ bytes: Buffer; stats: Stats }> {
  const { maxBytes, minBytes = 0 } = options;
  const { handle, stats } = await openSafeRegularFile(filePath);
  try {
    if (stats.size > maxBytes) {
      throw new SafeFileReadError("too-large", "File exceeds maximum allowed size.");
    }
    const chunks: Buffer[] = [];
    let total = 0;
    const initialSize = stats.size > 0
      ? Math.min(stats.size + 1, READ_CHUNK_BYTES)
      : EOF_PROBE_BYTES;
    let nextChunkBytes = Math.max(1, Math.min(initialSize, maxBytes + 1));
    while (true) {
      const remainingAllowance = maxBytes + 1 - total;
      const targetLength = Math.min(nextChunkBytes, remainingAllowance);
      const chunk = Buffer.allocUnsafe(targetLength);
      const { bytesRead } = await handle.read(chunk, 0, targetLength, total);
      if (bytesRead === 0) {
        break;
      }
      // Copy out of a large buffer when a short read used less than half of it
      // so callers do not pin oversized unused ArrayBuffer slabs in memory.
      const slice = targetLength > EOF_PROBE_BYTES && bytesRead < targetLength / 2
        ? Buffer.from(chunk.subarray(0, bytesRead))
        : chunk.subarray(0, bytesRead);
      chunks.push(slice);
      total += bytesRead;
      if (total > maxBytes) {
        throw new SafeFileReadError("too-large", "File exceeds maximum allowed size.");
      }
      if (total < stats.size) {
        nextChunkBytes = Math.min(stats.size - total + 1, READ_CHUNK_BYTES);
      } else if (bytesRead < targetLength) {
        nextChunkBytes = EOF_PROBE_BYTES;
      } else {
        nextChunkBytes = READ_CHUNK_BYTES;
      }
    }
    if (total < minBytes) {
      throw new SafeFileReadError("too-small", "File is empty or smaller than expected.");
    }
    const bytes = chunks.length === 1 ? chunks[0]! : Buffer.concat(chunks, total);
    return { bytes, stats };
  } finally {
    await handle.close().catch(() => undefined);
  }
}
