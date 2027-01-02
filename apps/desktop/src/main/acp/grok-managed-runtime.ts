// PwrAgent's managed Grok Build is SpaceXAI's official native binary from the
// `@xai-official/grok` npm platform packages, verified by npm's published
// SHA-512 integrity hash. xAI's standalone installer script downloads a binary
// with no published checksum; the npm packages carry the exact same native
// binary (brotli-compressed, static on Linux) with an immutable SHA-512.

import { execFile as execFileCallback } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import path from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { ReadableStream as NodeReadableStream } from "node:stream/web";
import { promisify } from "node:util";
import { createBrotliDecompress } from "node:zlib";
import { extract } from "tar";
import {
  isSupportedGrokCliVersion,
  MINIMUM_GROK_CLI_VERSION,
} from "./acp-agent-capabilities.js";
import {
  compareGrokVersions,
  type GrokReleaseStatus,
  type GrokRuntimeStatus,
} from "../../shared/grok-setup.js";
import { buildPwrAgentChildProcessEnv } from "../child-process-env.js";
import { getMainLogger } from "../log.js";
import type { ManagedRuntimeProgressReporter } from "../managed-runtime-progress.js";
import { isProcessIdAlive } from "../process-tree.js";
import { resolvePwragentRoot } from "../profile.js";

const execFile = promisify(execFileCallback);
const log = getMainLogger("pwragent:grok-managed-runtime");

export const GROK_NPM_REGISTRY = "https://registry.npmjs.org";
export const GROK_NPM_PACKAGE = "@xai-official/grok";
export const MANAGED_GROK_ROOT_SEGMENTS = ["agents", "grok"] as const;
/** Tells Grok's built-in updater that PwrAgent owns this binary. */
export const MANAGED_GROK_ENV = { GROK_INSTALLER: "pwragent" } as const;

const ACTIVE_RECORD_NAME = "active.json";
const ACTIVE_RECORD_SCHEMA_VERSION = 1;
const VERSION_PATTERN = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
const RELEASE_DIR_PATTERN = /^((?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*))-[a-f0-9]{16}$/;
const USE_MARKER_PREFIX = ".pwragent-use-";
const USE_MARKER_PATTERN = /^\.pwragent-use-([1-9]\d*)$/;
const MAX_METADATA_BYTES = 256 * 1024;
const MAX_ARCHIVE_BYTES = 256 * 1024 * 1024;
const MAX_DECOMPRESSED_BYTES = 512 * 1024 * 1024;
const LOOKUP_TIMEOUT_MS = 30_000;
const DOWNLOAD_TIMEOUT_MS = 5 * 60_000;
const VERSION_PROBE_TIMEOUT_MS = 30_000;

export type ManagedGrokRuntime = {
  command: string;
  version: string;
};

export type ManagedGrokStatus = GrokRuntimeStatus;
export type GrokReleaseCheck = GrokReleaseStatus;

type RuntimeLocation = {
  rootDir?: string;
  platform?: NodeJS.Platform;
  arch?: string;
};

type InstallOptions = RuntimeLocation & {
  signal?: AbortSignal;
  progress?: ManagedRuntimeProgressReporter;
  /** Test seams. Production uses the npm registry and `grok --version`. */
  fetch?: typeof globalThis.fetch;
  probeVersion?: (command: string) => Promise<string>;
  isProcessAlive?: (pid: number) => boolean;
  now?: () => number;
};

type ReleaseCheckOptions = RuntimeLocation & {
  /** Reuse a check answered within this many milliseconds. `0` always asks. */
  maxAgeMs?: number;
  signal?: AbortSignal;
  now?: () => number;
  fetch?: typeof globalThis.fetch;
};

type NpmGrokRelease = {
  version: string;
  platformPackage: string;
  tarballUrl: string;
  sha512: string;
};

type ActiveGrokRecord = {
  schemaVersion: typeof ACTIVE_RECORD_SCHEMA_VERSION;
  version: string;
  releaseDir: string;
  sha512: string;
  installedAt: number;
};

const activeInstalls = new Set<string>();
const releaseChecks = new Map<string, GrokReleaseCheck>();
const pendingReleaseChecks = new Map<string, Promise<GrokReleaseCheck>>();
const markedRuntimeCommands = new Map<string, string>();

/** Forget cached release checks and active markers. Test seam. */
export function resetGrokReleaseChecks(): void {
  releaseChecks.clear();
  pendingReleaseChecks.clear();
  markedRuntimeCommands.clear();
}

export function managedGrokRoot(options?: { managedRoot?: string; rootDir?: string }): string {
  return path.resolve(
    options?.rootDir
      ?? options?.managedRoot
      ?? path.join(resolvePwragentRoot(), ...MANAGED_GROK_ROOT_SEGMENTS),
  );
}

/** The official xAI npm package holding this host's native binary, or undefined. */
export function grokPlatformPackage(
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch,
): string | undefined {
  const supportedPlatform = platform === "darwin" || platform === "linux" || platform === "win32";
  const supportedArch = arch === "arm64" || arch === "x64";
  return supportedPlatform && supportedArch ? `${GROK_NPM_PACKAGE}-${platform}-${arch}` : undefined;
}

export function isGrokVersion(value: string): boolean {
  return value.length <= 32 && value === value.trim() && VERSION_PATTERN.test(value);
}

export function parseGrokVersionOutput(output: string | undefined): string | undefined {
  const trimmed = output?.trim();
  if (!trimmed) return undefined;
  const match = /\b((?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*))\b/.exec(trimmed);
  return match?.[1];
}

function grokExecutableName(platform: NodeJS.Platform): string {
  return platform === "win32" ? "grok.exe" : "grok";
}

function grokBinaryRelativePath(platform: NodeJS.Platform): [string, string] {
  return ["bin", grokExecutableName(platform)];
}

function supportsManagedInstall(options?: RuntimeLocation): boolean {
  return grokPlatformPackage(options?.platform, options?.arch) !== undefined;
}

function rootFor(options?: RuntimeLocation): string {
  return managedGrokRoot({ rootDir: options?.rootDir });
}

/** Return the active managed Grok command already observed by this process. */
export function resolveActiveManagedGrokCommand(
  rootDir = managedGrokRoot(),
): string | undefined {
  return markedRuntimeCommands.get(path.resolve(rootDir));
}

/**
 * Whether `command` points inside PwrAgent's managed Grok versions directory.
 * Used to stamp `GROK_INSTALLER=pwragent` and route update checks through
 * PwrAgent's managed installer instead of the external vendor notice.
 */
export function isManagedGrokCommand(
  command: string | undefined,
  options?: { managedRoot?: string; rootDir?: string },
): boolean {
  if (!command) return false;
  const versionsDir = path.join(managedGrokRoot(options), "versions");
  const relative = path.relative(versionsDir, path.resolve(command));
  if (!relative || relative.startsWith("..") || path.isAbsolute(relative)) {
    return false;
  }
  const [releaseDir, ...rest] = relative.split(path.sep);
  return Boolean(releaseDir && rest.length > 0);
}

/** Read the installed managed Grok runtime without launching it or touching the network. */
export async function readManagedGrokStatus(
  options?: RuntimeLocation,
): Promise<ManagedGrokStatus> {
  if (!supportsManagedInstall(options)) return { status: "unsupported" };
  const root = rootFor(options);
  const platform = options?.platform ?? process.platform;
  const runtime = await readActiveGrokRuntime(root, platform);
  if (runtime) {
    if (markedRuntimeCommands.get(root) !== runtime.command) {
      await markVersionInUse(path.dirname(path.dirname(runtime.command))).catch(() => undefined);
      markedRuntimeCommands.set(root, runtime.command);
    }
    return { status: "installed", runtime };
  }
  markedRuntimeCommands.delete(root);
  return { status: "not-installed" };
}

async function readActiveGrokRuntime(
  root: string,
  platform: NodeJS.Platform,
): Promise<ManagedGrokRuntime | undefined> {
  let raw: Partial<ActiveGrokRecord>;
  try {
    raw = JSON.parse(await readFile(path.join(root, ACTIVE_RECORD_NAME), "utf8")) as Partial<ActiveGrokRecord>;
  } catch (error) {
    if (["ENOENT", "ENOTDIR", "EISDIR"].includes((error as NodeJS.ErrnoException).code ?? "")) {
      return undefined;
    }
    return undefined;
  }
  if (
    raw.schemaVersion !== ACTIVE_RECORD_SCHEMA_VERSION
    || typeof raw.version !== "string"
    || !isGrokVersion(raw.version)
    || !isSupportedGrokCliVersion(raw.version)
    || typeof raw.releaseDir !== "string"
    || !RELEASE_DIR_PATTERN.test(raw.releaseDir)
    || typeof raw.sha512 !== "string"
    || !/^[a-f0-9]{128}$/i.test(raw.sha512)
  ) {
    return undefined;
  }
  const releaseMatch = RELEASE_DIR_PATTERN.exec(raw.releaseDir);
  if (releaseMatch?.[1] !== raw.version) return undefined;
  const command = path.join(root, "versions", raw.releaseDir, ...grokBinaryRelativePath(platform));
  try {
    const [rootInfo, versionsInfo, releaseInfo, binaryInfo] = await Promise.all([
      lstat(root),
      lstat(path.join(root, "versions")),
      lstat(path.join(root, "versions", raw.releaseDir)),
      lstat(command),
    ]);
    const executableOk = platform === "win32" || process.platform === "win32" || (binaryInfo.mode & 0o100) !== 0;
    if (
      rootInfo.isDirectory()
      && versionsInfo.isDirectory()
      && releaseInfo.isDirectory()
      && binaryInfo.isFile()
      && executableOk
    ) {
      return { command, version: raw.version };
    }
  } catch {
    return undefined;
  }
  return undefined;
}

/**
 * Check npm for SpaceXAI's latest official Grok release, without downloading
 * or launching anything. Reuses an answer within `maxAgeMs` and coalesces
 * concurrent callers.
 */
export async function checkLatestGrokRelease(
  options: ReleaseCheckOptions = {},
): Promise<GrokReleaseCheck> {
  const platformPackage = grokPlatformPackage(options.platform, options.arch);
  if (!platformPackage) {
    throw new Error("Managed Grok Build installation is not supported on this platform.");
  }
  const key = `${rootFor(options)}:${platformPackage}`;
  const now = options.now ?? Date.now;
  const cached = releaseChecks.get(key);
  if (cached && now() - cached.checkedAt < (options.maxAgeMs ?? 0)) {
    return cached;
  }
  let check = pendingReleaseChecks.get(key);
  if (!check) {
    check = (async () => {
      const release = await fetchLatestRelease(
        platformPackage,
        AbortSignal.timeout(LOOKUP_TIMEOUT_MS),
        options.fetch ?? globalThis.fetch,
      );
      const result: GrokReleaseCheck = {
        latestVersion: release.version,
        checkedAt: now(),
      };
      releaseChecks.set(key, result);
      return result;
    })().finally(() => {
      pendingReleaseChecks.delete(key);
    });
    pendingReleaseChecks.set(key, check);
  }
  return await abortable(check, options.signal);
}

/**
 * Download, verify (npm SHA-512), brotli-decompress, probe `grok --version`,
 * and atomically activate SpaceXAI's current official Grok release.
 */
export async function installManagedGrokRuntime(
  options: InstallOptions = {},
): Promise<ManagedGrokRuntime> {
  const platform = options.platform ?? process.platform;
  const arch = options.arch ?? process.arch;
  const platformPackage = grokPlatformPackage(platform, arch);
  if (!platformPackage) {
    throw new Error("Managed Grok Build installation is not supported on this platform.");
  }
  options.signal?.throwIfAborted();
  const root = rootFor(options);
  if (activeInstalls.has(root)) {
    throw new Error("Grok Build installation is already in progress.");
  }
  activeInstalls.add(root);
  try {
    return await installRelease(root, platform, platformPackage, options);
  } finally {
    activeInstalls.delete(root);
  }
}

async function installRelease(
  root: string,
  platform: NodeJS.Platform,
  platformPackage: string,
  options: InstallOptions,
): Promise<ManagedGrokRuntime> {
  options.progress?.checking();
  const now = options.now ?? Date.now;
  const fetchImpl = options.fetch ?? globalThis.fetch;
  const downloadTimeout = AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS);
  const downloadSignal = options.signal
    ? AbortSignal.any([options.signal, downloadTimeout])
    : downloadTimeout;

  const release = await fetchLatestRelease(platformPackage, downloadSignal, fetchImpl);
  if (!isSupportedGrokCliVersion(release.version)) {
    throw new Error(
      `Grok Build release ${release.version} is older than the minimum supported version ${MINIMUM_GROK_CLI_VERSION}.`,
    );
  }
  releaseChecks.set(`${root}:${platformPackage}`, {
    latestVersion: release.version,
    checkedAt: now(),
  });

  const previous = await readActiveGrokRuntime(root, platform);
  if (previous && compareGrokVersions(previous.version, release.version) > 0) {
    // Never downgrade an active managed install silently.
    await markVersionInUse(path.dirname(path.dirname(previous.command))).catch(() => undefined);
    markedRuntimeCommands.set(root, previous.command);
    return previous;
  }

  await mkdir(root, { recursive: true, mode: 0o700 });
  const rootStat = await lstat(root);
  if (!rootStat.isDirectory()) {
    throw new Error("Invalid managed Grok directory.");
  }
  const versionsDir = path.join(root, "versions");
  await mkdir(versionsDir, { recursive: true, mode: 0o700 });

  const releaseDir = `${release.version}-${release.sha512.slice(0, 16)}`;
  const targetDir = path.join(versionsDir, releaseDir);
  const targetCommand = path.join(targetDir, ...grokBinaryRelativePath(platform));

  const staging = await mkdtemp(path.join(root, `.install-${process.pid}-`));
  try {
    const archivePath = path.join(staging, "package.tgz");
    await downloadArchive(release, archivePath, downloadSignal, fetchImpl, options.progress);
    options.signal?.throwIfAborted();

    options.progress?.unpacking(release.version);
    const stagedReleaseDir = path.join(staging, "release");
    const stagedCommand = await extractAndDecompressBinary(archivePath, stagedReleaseDir, platform);
    options.signal?.throwIfAborted();

    options.progress?.activating(release.version);
    const probe = options.probeVersion ?? defaultProbeVersion;
    const probedOutput = await probe(stagedCommand);
    const probedVersion = parseGrokVersionOutput(probedOutput);
    if (probedVersion !== release.version) {
      throw new Error(
        `Grok Build version verification failed: expected ${release.version}, got ${probedVersion ?? "unknown"}.`,
      );
    }
    options.signal?.throwIfAborted();

    const isAlive = options.isProcessAlive ?? isProcessIdAlive;
    return await withGrokActivationLock(root, isAlive, options.signal, async () => {
      options.signal?.throwIfAborted();
      const latestActive = await readActiveGrokRuntime(root, platform);
      if (latestActive && compareGrokVersions(latestActive.version, release.version) > 0) {
        // Another process published a newer release while this download ran.
        // Keep the newer active runtime instead of silently downgrading.
        await markVersionInUse(path.dirname(path.dirname(latestActive.command))).catch(() => undefined);
        markedRuntimeCommands.set(root, latestActive.command);
        return latestActive;
      }

      const intactSameDigest = await isVerifiedReleaseDirIntact(
        targetDir,
        targetCommand,
        platform,
        probe,
        release.version,
      );
      if (intactSameDigest) {
        // Reusing an intact same-digest directory avoids renaming a running
        // binary (which fails with EPERM/EBUSY on Windows) and preserves every
        // sibling process's `.pwragent-use-*` marker.
        await markVersionInUse(targetDir);
        await writeActiveRecord(root, {
          schemaVersion: ACTIVE_RECORD_SCHEMA_VERSION,
          version: release.version,
          releaseDir,
          sha512: release.sha512,
          installedAt: now(),
        });
      } else {
        const displaced = await placeReleaseDirectory(stagedReleaseDir, targetDir);
        try {
          if (displaced) {
            await preserveLiveUseMarkers(displaced, targetDir, isAlive);
          }
          await markVersionInUse(targetDir);
          await writeActiveRecord(root, {
            schemaVersion: ACTIVE_RECORD_SCHEMA_VERSION,
            version: release.version,
            releaseDir,
            sha512: release.sha512,
            installedAt: now(),
          });
        } catch (error) {
          if (displaced) {
            await rm(targetDir, { recursive: true, force: true }).catch(() => undefined);
            await rename(displaced, targetDir).catch(() => undefined);
          }
          throw error;
        }
        if (displaced) {
          await rm(displaced, { recursive: true, force: true }).catch(() => undefined);
        }
      }

      markedRuntimeCommands.set(root, targetCommand);
      await pruneOldVersions(versionsDir, releaseDir, latestActive ?? previous, isAlive).catch(
        () => undefined,
      );
      return { command: targetCommand, version: release.version };
    });
  } finally {
    await rm(staging, { recursive: true, force: true }).catch(() => {
      log.warn("Could not clean up a Grok Build installation staging directory");
    });
  }
}

const ACTIVATION_LOCK_NAME = ".activate.lock";
const ACTIVATION_LOCK_STALE_MS = 30_000;
const ACTIVATION_LOCK_WAIT_MS = 10_000;
const ACTIVATION_LOCK_POLL_MS = 25;

async function withGrokActivationLock<T>(
  root: string,
  isAlive: (pid: number) => boolean,
  signal: AbortSignal | undefined,
  fn: () => Promise<T>,
): Promise<T> {
  const lockDir = path.join(root, ACTIVATION_LOCK_NAME);
  const ownerFile = path.join(lockDir, "owner.json");
  const deadline = Date.now() + ACTIVATION_LOCK_WAIT_MS;
  while (true) {
    signal?.throwIfAborted();
    try {
      await mkdir(lockDir, { mode: 0o700 });
      await writeFile(
        ownerFile,
        JSON.stringify({ pid: process.pid, createdAt: Date.now() }),
        { encoding: "utf8", mode: 0o600 },
      ).catch(() => undefined);
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") {
        throw error;
      }
      const stale = await isActivationLockStale(lockDir, ownerFile, isAlive);
      if (stale) {
        await rm(lockDir, { recursive: true, force: true }).catch(() => undefined);
        continue;
      }
      if (Date.now() >= deadline) {
        throw new Error("Timed out waiting for another Grok Build installation to finish.", { cause: error });
      }
      await new Promise<void>((resolve) => setTimeout(resolve, ACTIVATION_LOCK_POLL_MS));
    }
  }
  try {
    return await fn();
  } finally {
    await rm(lockDir, { recursive: true, force: true }).catch(() => undefined);
  }
}

async function isActivationLockStale(
  lockDir: string,
  ownerFile: string,
  isAlive: (pid: number) => boolean,
): Promise<boolean> {
  try {
    const raw = JSON.parse(await readFile(ownerFile, "utf8")) as { pid?: unknown; createdAt?: unknown };
    if (typeof raw.pid === "number" && Number.isInteger(raw.pid) && raw.pid > 0) {
      if (!isAlive(raw.pid)) return true;
      if (typeof raw.createdAt === "number" && Date.now() - raw.createdAt > ACTIVATION_LOCK_STALE_MS) {
        return true;
      }
      return false;
    }
  } catch {
    // Owner file may not have been written yet; fall back to directory age.
  }
  try {
    const info = await lstat(lockDir);
    return Date.now() - info.mtimeMs > ACTIVATION_LOCK_STALE_MS;
  } catch {
    return true;
  }
}

async function isVerifiedReleaseDirIntact(
  targetDir: string,
  targetCommand: string,
  platform: NodeJS.Platform,
  probe: (command: string) => Promise<string>,
  expectedVersion: string,
): Promise<boolean> {
  try {
    const [dirInfo, binInfo] = await Promise.all([lstat(targetDir), lstat(targetCommand)]);
    const executableOk = platform === "win32" || process.platform === "win32" || (binInfo.mode & 0o100) !== 0;
    if (!dirInfo.isDirectory() || !binInfo.isFile() || !executableOk) {
      return false;
    }
    const probed = parseGrokVersionOutput(await probe(targetCommand));
    return probed === expectedVersion;
  } catch {
    return false;
  }
}

async function preserveLiveUseMarkers(
  sourceDir: string,
  targetDir: string,
  isAlive: (pid: number) => boolean,
): Promise<void> {
  const files = await readdir(sourceDir).catch(() => []);
  for (const file of files) {
    const match = USE_MARKER_PATTERN.exec(file);
    if (!match) continue;
    const pid = Number(match[1]);
    if (!Number.isInteger(pid) || pid <= 0 || !isAlive(pid)) continue;
    await writeFile(path.join(targetDir, file), `${pid}\n`, { encoding: "utf8", mode: 0o600 }).catch(
      () => undefined,
    );
  }
}

async function placeReleaseDirectory(
  stagedReleaseDir: string,
  targetDir: string,
): Promise<string | undefined> {
  let displaced: string | undefined;
  try {
    await lstat(targetDir);
    displaced = `${targetDir}.displaced-${process.pid}-${Date.now()}`;
    await rename(targetDir, displaced);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      throw error;
    }
  }
  try {
    await rename(stagedReleaseDir, targetDir);
  } catch (error) {
    if (displaced) {
      await rename(displaced, targetDir).catch(() => undefined);
    }
    throw error;
  }
  return displaced;
}

async function writeActiveRecord(root: string, record: ActiveGrokRecord): Promise<void> {
  const tempPath = path.join(root, `.${ACTIVE_RECORD_NAME}.${process.pid}.${Date.now()}.tmp`);
  await writeFile(tempPath, `${JSON.stringify(record, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
  await rename(tempPath, path.join(root, ACTIVE_RECORD_NAME));
}

async function markVersionInUse(versionDir: string): Promise<void> {
  const markerPath = path.join(versionDir, `${USE_MARKER_PREFIX}${process.pid}`);
  await writeFile(markerPath, `${process.pid}\n`, { encoding: "utf8", mode: 0o600 });
}

async function pruneOldVersions(
  versionsDir: string,
  activeReleaseDir: string,
  previous: ManagedGrokRuntime | undefined,
  isAlive: (pid: number) => boolean,
): Promise<void> {
  const entries = await readdir(versionsDir, { withFileTypes: true }).catch(() => []);
  const previousReleaseDir = previous
    ? path.basename(path.dirname(path.dirname(previous.command)))
    : undefined;
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    if (entry.name === activeReleaseDir || entry.name === previousReleaseDir) continue;
    const versionDir = path.join(versionsDir, entry.name);
    if (await hasLiveUseMarker(versionDir, isAlive)) continue;
    await rm(versionDir, { recursive: true, force: true }).catch(() => undefined);
  }
}

async function hasLiveUseMarker(
  versionDir: string,
  isAlive: (pid: number) => boolean,
): Promise<boolean> {
  const files = await readdir(versionDir).catch(() => []);
  for (const file of files) {
    const match = USE_MARKER_PATTERN.exec(file);
    if (!match) continue;
    const pid = Number(match[1]);
    if (Number.isInteger(pid) && pid > 0 && isAlive(pid)) {
      return true;
    }
    await rm(path.join(versionDir, file), { force: true }).catch(() => undefined);
  }
  return false;
}

function parseNpmSha512Hex(integrity: unknown): string | undefined {
  if (typeof integrity !== "string" || !integrity.startsWith("sha512-")) {
    return undefined;
  }
  const base64 = integrity.slice("sha512-".length).trim();
  if (!base64) return undefined;
  const decoded = Buffer.from(base64, "base64");
  if (decoded.length !== 64) return undefined;
  const hex = decoded.toString("hex");
  return /^[a-f0-9]{128}$/.test(hex) ? hex : undefined;
}

async function fetchJsonBounded(
  url: string,
  signal: AbortSignal,
  fetchImpl: typeof globalThis.fetch,
): Promise<unknown> {
  const response = await fetchImpl(url, {
    headers: { Accept: "application/json" },
    redirect: "error",
    signal,
  });
  if (!response.ok || !response.body) {
    await response.body?.cancel().catch(() => undefined);
    throw new Error(`Grok Build release lookup failed (HTTP ${response.status}).`);
  }
  const contentLength = Number(response.headers.get("content-length"));
  if (Number.isFinite(contentLength) && contentLength > MAX_METADATA_BYTES) {
    await response.body.cancel().catch(() => undefined);
    throw new Error("Grok Build release metadata exceeded its size limit.");
  }
  const chunks: Buffer[] = [];
  let bytesRead = 0;
  for await (const chunk of Readable.fromWeb(response.body as unknown as NodeReadableStream<Uint8Array>, { signal })) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    bytesRead += buffer.length;
    if (bytesRead > MAX_METADATA_BYTES) {
      throw new Error("Grok Build release metadata exceeded its size limit.");
    }
    chunks.push(buffer);
  }
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

async function fetchLatestRelease(
  platformPackage: string,
  signal: AbortSignal,
  fetchImpl: typeof globalThis.fetch,
): Promise<NpmGrokRelease> {
  const latestPayload = (await fetchJsonBounded(
    `${GROK_NPM_REGISTRY}/${GROK_NPM_PACKAGE}/latest`,
    signal,
    fetchImpl,
  )) as { version?: unknown } | null;
  const version = typeof latestPayload?.version === "string" ? latestPayload.version.trim() : "";
  if (!isGrokVersion(version)) {
    throw new Error("Invalid Grok Build release version from npm.");
  }

  const platformPayload = (await fetchJsonBounded(
    `${GROK_NPM_REGISTRY}/${platformPackage}/${version}`,
    signal,
    fetchImpl,
  )) as {
    version?: unknown;
    dist?: { tarball?: unknown; integrity?: unknown };
  } | null;

  const tarballUrl = typeof platformPayload?.dist?.tarball === "string"
    ? platformPayload.dist.tarball.trim()
    : "";
  const sha512 = parseNpmSha512Hex(platformPayload?.dist?.integrity);
  const expectedPrefix = `${GROK_NPM_REGISTRY}/${platformPackage}/-/`;
  if (
    platformPayload?.version !== version
    || !tarballUrl.startsWith(expectedPrefix)
    || !tarballUrl.endsWith(".tgz")
    || !sha512
  ) {
    throw new Error(`Grok Build ${version} has no verified release package for ${platformPackage}.`);
  }

  return {
    version,
    platformPackage,
    tarballUrl,
    sha512,
  };
}

async function downloadArchive(
  release: NpmGrokRelease,
  archivePath: string,
  signal: AbortSignal,
  fetchImpl: typeof globalThis.fetch,
  progress?: ManagedRuntimeProgressReporter,
): Promise<void> {
  const response = await fetchImpl(release.tarballUrl, { redirect: "error", signal });
  if (!response.ok || !response.body) {
    await response.body?.cancel().catch(() => undefined);
    throw new Error(`Grok Build download failed (HTTP ${response.status}).`);
  }
  const headerLength = Number(response.headers.get("content-length"));
  const totalBytes = Number.isFinite(headerLength) && headerLength > 0 ? headerLength : undefined;
  if (totalBytes !== undefined && totalBytes > MAX_ARCHIVE_BYTES) {
    await response.body.cancel().catch(() => undefined);
    throw new Error("Grok Build archive exceeded its size limit.");
  }

  const hash = createHash("sha512");
  let receivedBytes = 0;
  const reportChunk = progress?.downloading(release.version, totalBytes);
  const meter = new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      receivedBytes += chunk.length;
      if (receivedBytes > MAX_ARCHIVE_BYTES) {
        callback(new Error("Grok Build archive exceeded its size limit."));
        return;
      }
      hash.update(chunk);
      reportChunk?.(chunk.length);
      callback(null, chunk);
    },
  });

  await pipeline(
    Readable.fromWeb(response.body as unknown as NodeReadableStream<Uint8Array>, { signal }),
    meter,
    createWriteStream(archivePath, { mode: 0o600 }),
  );
  progress?.verifying(release.version);
  const actualSha512 = hash.digest("hex");
  if (actualSha512 !== release.sha512) {
    throw new Error("Grok Build download checksum verification failed.");
  }
}

async function extractAndDecompressBinary(
  archivePath: string,
  targetReleaseDir: string,
  platform: NodeJS.Platform,
): Promise<string> {
  const exeName = grokExecutableName(platform);
  const compressedEntry = `package/bin/${exeName}.br`;
  const plainEntry = `package/bin/${exeName}`;
  const unpackDir = `${targetReleaseDir}.unpack`;
  await mkdir(unpackDir, { recursive: true, mode: 0o700 });
  let matchedEntry: "compressed" | "plain" | undefined;
  try {
    await extract({
      file: archivePath,
      cwd: unpackDir,
      strict: true,
      preserveOwner: false,
      filter: (entryPath, stat) => {
        const normalized = entryPath.replace(/\\/g, "/").replace(/^\.\//, "");
        if (normalized !== compressedEntry && normalized !== plainEntry) {
          return false;
        }
        const type = "type" in stat ? stat.type : undefined;
        if (type && type !== "File") {
          return false;
        }
        if (normalized === compressedEntry) {
          matchedEntry = "compressed";
        } else if (matchedEntry !== "compressed") {
          matchedEntry = "plain";
        }
        return true;
      },
    });
    if (!matchedEntry) {
      throw new Error(`Grok Build archive did not contain ${compressedEntry}.`);
    }
    const extractedName = matchedEntry === "compressed" ? `${exeName}.br` : exeName;
    const extractedPath = path.join(unpackDir, "package", "bin", extractedName);
    const canonicalUnpack = await realpath(unpackDir);
    const canonicalExtracted = await realpath(extractedPath);
    if (!canonicalExtracted.startsWith(`${canonicalUnpack}${path.sep}`)) {
      throw new Error("Grok Build archive entry escaped its staging directory.");
    }

    const binDir = path.join(targetReleaseDir, "bin");
    await mkdir(binDir, { recursive: true, mode: 0o755 });
    const binaryPath = path.join(binDir, exeName);

    let extractedBytes = 0;
    const sizeLimiter = new Transform({
      transform(chunk: Buffer, _encoding, callback) {
        extractedBytes += chunk.length;
        if (extractedBytes > MAX_DECOMPRESSED_BYTES) {
          callback(new Error("Decompressed Grok Build binary exceeded its size limit."));
          return;
        }
        callback(null, chunk);
      },
    });
    if (matchedEntry === "compressed") {
      await pipeline(
        createReadStream(canonicalExtracted),
        createBrotliDecompress(),
        sizeLimiter,
        createWriteStream(binaryPath, { mode: 0o755 }),
      );
    } else {
      await pipeline(
        createReadStream(canonicalExtracted),
        sizeLimiter,
        createWriteStream(binaryPath, { mode: 0o755 }),
      );
    }
    if (platform !== "win32") {
      await chmod(binaryPath, 0o755);
    }
    return binaryPath;
  } finally {
    await rm(unpackDir, { recursive: true, force: true }).catch(() => undefined);
  }
}

async function defaultProbeVersion(command: string): Promise<string> {
  const { stdout } = await execFile(command, ["--version"], {
    env: buildPwrAgentChildProcessEnv(process.env, {
      NO_COLOR: "1",
      ...MANAGED_GROK_ENV,
    }),
    timeout: VERSION_PROBE_TIMEOUT_MS,
    maxBuffer: 64 * 1024,
  });
  return stdout;
}

async function abortable<T>(promise: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  if (!signal) return await promise;
  signal.throwIfAborted();
  let onAbort: (() => void) | undefined;
  const aborted = new Promise<never>((_, reject) => {
    onAbort = () => reject(signal.reason);
    signal.addEventListener("abort", onAbort, { once: true });
  });
  try {
    return await Promise.race([promise, aborted]);
  } finally {
    if (onAbort) signal.removeEventListener("abort", onAbort);
  }
}
