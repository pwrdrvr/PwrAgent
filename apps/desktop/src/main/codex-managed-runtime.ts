import { fetchGitHubReleaseMetadata, ReleaseCheckDeferredError } from "./github-release-cache.js";
import type { DesktopUpdateChannel, ManagedCodexTrackLookup } from "@pwragent/shared/contracts/settings";
import {
  MANAGED_CODEX_BUILD_CHANNEL_DEFAULT,
  parseDesktopUpdateChannel,
} from "@pwragent/shared/contracts/settings";
import { createHash, randomUUID } from "node:crypto";
import { execFile as execFileCallback } from "node:child_process";
import {
  createReadStream,
  createWriteStream,
  existsSync,
} from "node:fs";
import {
  chmod,
  link,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rename,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import path from "node:path";
import { Readable, Transform } from "node:stream";
import type { ReadableStream as NodeReadableStream } from "node:stream/web";
import { pipeline } from "node:stream/promises";
import { promisify } from "node:util";
import type { Bundle as SigstoreBundle } from "sigstore";
import { getMainLogger } from "./log.js";
import {
  verifyMacosCodeModeHostJitEntitlements,
  verifyMatchingPlatformSignature,
} from "./managed-runtime-signature.js";
import { managedCodexRoot } from "./codex-build-channel.js";
import {
  createManagedRuntimeProgressReporter,
  type ManagedRuntimeProgressReporter,
} from "./managed-runtime-progress.js";

const execFile = promisify(execFileCallback);
const managedCodexLog = getMainLogger("pwragent:codex-managed-runtime");

export const MANAGED_CODEX_REPOSITORY = "pwrdrvr/codex";
export const MANAGED_CODEX_RELEASES_URL =
  `https://api.github.com/repos/${MANAGED_CODEX_REPOSITORY}/releases?per_page=20`;
export const MANAGED_CODEX_RELEASES_FEED_URL =
  `https://github.com/${MANAGED_CODEX_REPOSITORY}/releases.atom`;
// The capability probe remains authoritative. This floor only prevents a
// pre-integration downstream tag from becoming a download candidate.
export const MANAGED_CODEX_MINIMUM_SIGNED_TAG =
  "pwragent-v0.149.0-pwragent.2";
export const MANAGED_CODEX_CHECK_TTL_MS = 24 * 60 * 60_000;
export const MANAGED_CODEX_UPDATE_MANIFEST_NAME =
  "pwragent-codex-update-v1.json";
export const MANAGED_CODEX_UPDATE_SIGNATURE_NAME =
  "pwragent-codex-update-v1.json.sigstore.json";
export const MANAGED_CODEX_PUBLICATION_MARKER_NAME =
  "pwragent-codex-publication-complete-v1.json";
// The manifest describes every published target, so this limit must cover the
// largest sibling artifact even when the current machine downloads a smaller
// archive. Rust Linux bundles currently exceed 512 MiB because they carry the
// sandbox companion binaries alongside Codex.
const MANAGED_CODEX_MAX_ARCHIVE_BYTES = 768 * 1024 * 1024;
const MANAGED_CODEX_FETCH_TIMEOUT_MS = 5 * 60_000;
const MANAGED_CODEX_RETRY_BACKOFF_MS = 60 * 60_000;
const MANAGED_CODEX_METADATA_VERSION = 1;

export type ManagedCodexCheckMode = "once-per-process" | "ttl" | "force";

type GithubReleaseAsset = {
  browser_download_url?: unknown;
  digest?: unknown;
  name?: unknown;
  size?: unknown;
};

type GithubRelease = {
  assets?: unknown;
  draft?: unknown;
  prerelease?: unknown;
  published_at?: unknown;
  tag_name?: unknown;
};

export type ManagedCodexRelease = {
  archive: {
    digest?: string;
    name: string;
    size?: number;
    url: string;
  };
  checksum: {
    name: string;
    url: string;
  };
  completion: {
    name: string;
    url: string;
  };
  manifest: {
    name: string;
    url: string;
  };
  signature: {
    name: string;
    url: string;
  };
  publishedAt?: string;
  tag: string;
};

export type ManagedCodexMetadata = {
  asset: string;
  /** Track the check that installed this bundle was following. */
  channel?: DesktopUpdateChannel;
  checkedAt: number;
  installedAt: number;
  /** Newest promoted tag the last check saw, whichever track it served. */
  latestTag?: string;
  /** Newest tag overall the last check saw, promoted or not. */
  prereleaseTag?: string;
  repository: string;
  schemaVersion: number;
  sha256: string;
  tag: string;
  version: string;
};

export type ManagedCodexRuntime = {
  appServerCommand: string;
  codeModeHostCommand: string;
  command: string;
  metadata: ManagedCodexMetadata;
};

type ManagedCodexRuntimeOptions = {
  applicationCommand?: string;
  arch?: NodeJS.Architecture;
  channel?: DesktopUpdateChannel;
  checkMode?: ManagedCodexCheckMode;
  extractArchive?: (
    archivePath: string,
    targetDir: string,
    signal?: AbortSignal,
  ) => Promise<void>;
  fetch?: typeof globalThis.fetch;
  isProcessAlive?: (pid: number) => boolean;
  now?: () => number;
  /** The build confirmed for the selected track by a background TTL re-check. */
  onBackgroundUpdate?: (runtime: ManagedCodexRuntime) => Promise<void>;
  platform?: NodeJS.Platform;
  probeVersion?: (command: string) => Promise<string>;
  requirePlatformSignature?: boolean;
  rootDir?: string;
  signal?: AbortSignal;
  verifyMacosCodeModeHostEntitlements?: (command: string) => Promise<void>;
  verifySigstoreBundle?: typeof verifyManagedCodexSigstoreBundle;
  verifyPlatformSignature?: (
    command: string,
    applicationCommand: string,
    platform: NodeJS.Platform,
  ) => Promise<void>;
  waitForUpdate?: boolean;
};

type ManagedCodexManifestArtifact = {
  arch: string;
  archiveType: string;
  file: string;
  os: string;
  platform: string;
  sha256: string;
  size: number;
  target: string;
};

type ManagedCodexUpdateManifest = {
  artifacts: ManagedCodexManifestArtifact[];
  sourceCommit: string;
};

type ManagedCodexSigstoreVerification = {
  bundlePath: string;
  expectedSubjects: Record<string, string>;
  sourceCommit: string;
  tag: string;
  tufCachePath: string;
};

type BundleValidationOptions = {
  validation: "install" | "reuse";
  applicationCommand: string;
  platform: NodeJS.Platform;
  probeVersion?: ManagedCodexRuntimeOptions["probeVersion"];
  requirePlatformSignature: boolean;
  tag: string;
  verifyMacosCodeModeHostEntitlements?: (
    command: string,
  ) => Promise<void>;
  verifyPlatformSignature?: ManagedCodexRuntimeOptions["verifyPlatformSignature"];
};

type ParsedSemver = {
  major: number;
  minor: number;
  patch: number;
  prerelease: string[];
};

type ManagedCodexCheckResult = {
  kind: "confirmed" | "fallback";
  runtime: ManagedCodexRuntime;
};

const processChecks = new Set<string>();
const activeChecks = new Map<string, {
  channel: DesktopUpdateChannel;
  check: Promise<ManagedCodexCheckResult>;
}>();
const retryChecksAfter = new Map<string, number>();
const markedRuntimeCommands = new Map<string, string>();
const MANAGED_CODEX_ARTIFACT_TARGETS = [
  {
    arch: "arm64",
    archiveType: "tar.gz",
    os: "darwin",
    platform: "macos-aarch64",
    target: "aarch64-apple-darwin",
  },
  {
    arch: "x64",
    archiveType: "tar.gz",
    os: "darwin",
    platform: "macos-x86_64",
    target: "x86_64-apple-darwin",
  },
  {
    arch: "arm64",
    archiveType: "tar.gz",
    os: "linux",
    platform: "linux-aarch64",
    target: "aarch64-unknown-linux-gnu",
  },
  {
    arch: "x64",
    archiveType: "tar.gz",
    os: "linux",
    platform: "linux-x86_64",
    target: "x86_64-unknown-linux-gnu",
  },
  {
    arch: "x64",
    archiveType: "zip",
    os: "win32",
    platform: "windows-x86_64",
    target: "x86_64-pc-windows-msvc",
  },
] as const;

/**
 * Resolve a verified PwrAgent Codex distribution, installing or updating it
 * when the selected check policy requires. TTL callers receive a verified
 * cache immediately while its refresh runs in the background; the watcher can
 * opt into awaiting that refresh. A first install still fails instead of
 * selecting an arbitrary Codex.
 */
export async function ensureManagedCodexRuntime(
  options: ManagedCodexRuntimeOptions = {},
): Promise<ManagedCodexRuntime> {
  const rootDir = options.rootDir ?? managedCodexRoot();
  const checkMode = options.checkMode ?? "ttl";
  if (checkMode === "ttl" && !options.waitForUpdate) {
    const cached = await readCachedRuntime(rootDir, options);
    if (cached) {
      // Retain the executable before a background install can prune versions.
      const active = await activateRuntime(rootDir, cached, options);
      const now = options.now?.() ?? Date.now();
      // A cache installed for the other track still serves this launch, the
      // same as a stale one: startup never waits on a download. Its refresh
      // starts now rather than when the TTL runs out.
      if (
        (
          now - cached.metadata.checkedAt >= MANAGED_CODEX_CHECK_TTL_MS
          || isCachedForOtherTrack(cached, options)
        )
        && now >= (retryChecksAfter.get(rootDir) ?? 0)
      ) {
        void checkManagedCodexRuntime(rootDir, options).then(async (result) => {
          if (result.kind === "confirmed" && !options.signal?.aborted) {
            await options.onBackgroundUpdate?.(result.runtime);
          }
        }).catch((error) => {
          managedCodexLog.warn("managed_codex_background_update_failed", {
            error: error instanceof Error ? error.message : String(error),
            usingCachedTag: cached.metadata.tag,
          });
        });
      }
      return active;
    }
  }
  return (await checkManagedCodexRuntime(rootDir, options)).runtime;
}

async function checkManagedCodexRuntime(
  rootDir: string,
  options: ManagedCodexRuntimeOptions,
): Promise<ManagedCodexCheckResult> {
  const channel = options.channel ?? MANAGED_CODEX_BUILD_CHANNEL_DEFAULT;
  for (
    let existing = activeChecks.get(rootDir);
    existing;
    existing = activeChecks.get(rootDir)
  ) {
    if (existing.channel === channel) {
      return await existing.check;
    }
    // A check for the other track is installing into the same root. Joining
    // it would hand this caller that track's build — a track switch during a
    // background refresh would publish the build the operator just left.
    // Let it finish, then check this track.
    await existing.check.catch(() => undefined);
  }
  const check = runManagedCodexCheck(rootDir, channel, options)
    .finally(() => {
      if (activeChecks.get(rootDir)?.check === check) {
        activeChecks.delete(rootDir);
      }
    });
  activeChecks.set(rootDir, { channel, check });
  return await check;
}

async function runManagedCodexCheck(
  rootDir: string,
  channel: DesktopUpdateChannel,
  options: ManagedCodexRuntimeOptions,
): Promise<ManagedCodexCheckResult> {
  const now = options.now?.() ?? Date.now();
  const cached = await readCachedRuntime(rootDir, options);
  const checkMode = options.checkMode ?? "ttl";
  if (
    !(cached && isCachedForOtherTrack(cached, options))
    && (
      (checkMode === "once-per-process" && processChecks.has(rootDir))
      || (
        checkMode === "ttl"
        && cached
        && now - cached.metadata.checkedAt < MANAGED_CODEX_CHECK_TTL_MS
      )
    )
  ) {
    if (!cached) {
      throw new Error("No verified managed Codex runtime is installed.");
    }
    return {
      kind: cached.metadata.channel === channel ? "confirmed" : "fallback",
      runtime: await activateRuntime(rootDir, cached, options),
    };
  }

  processChecks.add(rootDir);
  const progress = createManagedRuntimeProgressReporter("codex");
  progress.checking();
  try {
    const { slots } = await fetchCompatibleReleaseSlots(options, channel);
    const release = slots[channel];
    if (!release) {
      throw new Error(
        `No compatible complete PwrAgent Codex release was found on the ${channel} track.`,
      );
    }
    // What each track resolved to, recorded on every check so Settings can
    // name both versions without a second network round trip. A check that
    // answered from the Atom feed saw one track only; carry the other track's
    // last known tag rather than blanking a version this machine already
    // learned.
    const latestTag = slots.latest?.tag ?? cached?.metadata.latestTag;
    const prereleaseTag =
      slots.prerelease?.tag ?? cached?.metadata.prereleaseTag;
    const observed = {
      channel,
      ...(latestTag ? { latestTag } : {}),
      ...(prereleaseTag ? { prereleaseTag } : {}),
    };
    // Preserve a verified legacy receipt before changing the shared pointer.
    if (cached?.metadata.channel && cached.metadata.channel !== channel) {
      await writeRuntimeReceipt(rootDir, trackReceiptName(cached.metadata.channel), cached.metadata, true);
    }
    const installed = cached?.metadata.tag === release.tag ? cached
      : await readRuntimeReceipt(
        rootDir,
        trackReceiptName(channel === "latest" ? "prerelease" : "latest"),
        options,
        release.tag,
      );
    if (installed) {
      const metadata = { ...installed.metadata, ...observed, checkedAt: now };
      await writeMetadata(rootDir, metadata);
      retryChecksAfter.delete(rootDir);
      // Nothing new to fetch: the check ends quietly instead of leaving a
      // "Checking" strip up for a build that was already installed.
      progress.idle();
      return {
        kind: "confirmed",
        runtime: await activateRuntime(rootDir, { ...installed, metadata }, options),
      };
    }
    const runtime = await installRelease(
      rootDir,
      release,
      now,
      options,
      observed,
      progress,
    );
    retryChecksAfter.delete(rootDir);
    managedCodexLog.info("managed_codex_runtime_installed", {
      asset: runtime.metadata.asset,
      command: runtime.command,
      tag: runtime.metadata.tag,
    });
    const active = await activateRuntime(rootDir, runtime, options);
    progress.ready(runtime.metadata.tag);
    return { kind: "confirmed", runtime: active };
  } catch (error) {
    managedCodexLog.warn("managed_codex_runtime_update_failed", {
      channel,
      error: error instanceof Error ? error.message : String(error),
      usingCachedTag: cached?.metadata.tag,
    });
    if (options.signal?.aborted) {
      // The operator turned the build off; there is nothing to report.
      progress.idle();
    } else {
      progress.failed(error, {
        ...(cached ? { fallbackTag: cached.metadata.tag } : {}),
      });
    }
    if (cached) {
      if (!options.signal?.aborted) {
        retryChecksAfter.set(rootDir, now + MANAGED_CODEX_RETRY_BACKOFF_MS);
      }
      return { kind: "fallback", runtime: await activateRuntime(rootDir, cached, options) };
    }
    throw error;
  }
}

/**
 * A legacy shared receipt from the other track can serve while the selected
 * track is checked. A receipt written before tracks existed names no channel.
 */
function isCachedForOtherTrack(
  cached: ManagedCodexRuntime,
  options: ManagedCodexRuntimeOptions,
): boolean {
  const channel = options.channel ?? MANAGED_CODEX_BUILD_CHANNEL_DEFAULT;
  return cached.metadata.channel !== undefined
    && cached.metadata.channel !== channel;
}

type ReleaseLookupOptions = Pick<
  ManagedCodexRuntimeOptions,
  "arch" | "checkMode" | "fetch" | "platform" | "signal"
>;

/** Read published versions without probing or installing a runtime. */
export async function readManagedCodexTrackTags(
  options: Pick<ReleaseLookupOptions, "arch" | "platform"> = {},
): Promise<ManagedCodexTrackLookup | undefined> {
  const { slots, observedAt } = await fetchCompatibleReleaseSlots(options);
  if (observedAt === undefined) return undefined;
  return { observedAt, latestTag: slots.latest?.tag, prereleaseTag: slots.prerelease?.tag };
}

async function fetchCompatibleReleaseSlots(
  options: ReleaseLookupOptions,
  channel?: DesktopUpdateChannel,
): Promise<{ slots: ManagedCodexReleaseSlots; observedAt?: number }> {
  const assetPlatform = managedCodexAssetPlatform(
    options.platform ?? process.platform,
    options.arch ?? process.arch,
  );
  if (!assetPlatform) {
    return { slots: {} };
  }
  const fetchImpl = options.fetch ?? globalThis.fetch;
  const init = {
    headers: {
      Accept: "application/vnd.github+json",
      "User-Agent": "PwrAgent-managed-codex-runtime",
      "X-GitHub-Api-Version": "2022-11-28",
    },
    signal: managedCodexFetchSignal(options.signal),
  };
  const response = await (options.fetch
    ? options.fetch(MANAGED_CODEX_RELEASES_URL, init)
    : fetchGitHubReleaseMetadata(MANAGED_CODEX_RELEASES_URL, init, {
      manual: options.checkMode === "force",
      ttlMs: MANAGED_CODEX_CHECK_TTL_MS,
      waitForReservation: true,
    })
  ).catch((error: unknown) => {
    if (error instanceof ReleaseCheckDeferredError && error.reason === "rate-limit") {
      // A persisted limit has the same feed fallback as a live 429, without REST.
      return new Response(null, { status: 429 });
    }
    throw error;
  });
  if (response.ok) {
    const releases = await response.json();
    if (!Array.isArray(releases)) {
      throw new Error("GitHub release check returned an invalid response.");
    }
    return {
      slots: selectManagedCodexReleaseSlots(releases, assetPlatform),
      observedAt: "observedAt" in response && typeof response.observedAt === "number"
        ? response.observedAt
        : undefined,
    };
  }
  if (response.status !== 403 && response.status !== 429) {
    throw new Error(
      `GitHub release check failed with HTTP ${response.status}.`,
    );
  }
  // Settings labels require a release record with the platform's assets.
  // Only an install may use the feed and verify the publication itself.
  if (channel === undefined) return { slots: {} };

  const feedResponse = await fetchImpl(MANAGED_CODEX_RELEASES_FEED_URL, {
    headers: { "User-Agent": "PwrAgent-managed-codex-runtime" },
    signal: managedCodexFetchSignal(options.signal),
  });
  if (!feedResponse.ok) {
    throw new Error(
      `GitHub release feed failed with HTTP ${feedResponse.status} after API HTTP ${response.status}.`,
    );
  }
  const fromFeed = selectManagedCodexReleaseFromFeed(
    await feedResponse.text(),
    assetPlatform,
    channel,
  );
  // The feed answers one track. Reporting the other track's slot from it
  // would be a guess, and Settings would print that guess as a version.
  return { slots: fromFeed ? { [channel]: fromFeed } : {} };
}

/**
 * The newest complete release on each track.
 *
 * `latest` holds the newest release GitHub reports as promoted; `prerelease`
 * holds the newest release overall. When the newest release is a promoted one
 * both slots hold it, which is the point: the tracks agree until a build is
 * published for testing, and the control stays meaningful in between.
 */
export type ManagedCodexReleaseSlots = {
  latest?: ManagedCodexRelease;
  prerelease?: ManagedCodexRelease;
};

export function selectManagedCodexReleaseSlots(
  releases: GithubRelease[],
  assetPlatform: string,
): ManagedCodexReleaseSlots {
  const candidates: Array<{
    prerelease: boolean;
    release: ManagedCodexRelease;
    version: ParsedSemver;
  }> = [];
  for (const release of releases) {
    const tag = typeof release.tag_name === "string"
      ? release.tag_name.trim()
      : "";
    const version = parseManagedCodexSemver(tag);
    if (
      release.draft === true
      || !isManagedCodexTagEligible(tag)
      || version === undefined
      || !Array.isArray(release.assets)
    ) {
      continue;
    }
    const assets = release.assets as GithubReleaseAsset[];
    const checksum = normalizedAsset(
      assets.find((asset) => asset.name === "SHA256SUMS"),
    );
    const completion = normalizedAsset(
      assets.find((asset) =>
        asset.name === MANAGED_CODEX_PUBLICATION_MARKER_NAME
      ),
    );
    const manifest = normalizedAsset(
      assets.find((asset) => asset.name === MANAGED_CODEX_UPDATE_MANIFEST_NAME),
    );
    const signature = normalizedAsset(
      assets.find((asset) => asset.name === MANAGED_CODEX_UPDATE_SIGNATURE_NAME),
    );
    const archive = normalizedAsset(
      assets.find((asset) =>
        typeof asset.name === "string"
        && asset.name === managedCodexArchiveName(tag, assetPlatform),
      ),
    );
    if (!checksum || !archive || !completion || !manifest || !signature) {
      continue;
    }
    candidates.push({
      prerelease: release.prerelease === true,
      release: {
        archive,
        checksum,
        completion,
        manifest,
        signature,
        ...(typeof release.published_at === "string"
          ? { publishedAt: release.published_at }
          : {}),
        tag,
      },
      version,
    });
  }
  // Precedence, not publish order. A promotion lands on a release published
  // days ago, and a repair to an older line is published last; either one
  // makes the newest entry in the response the wrong answer.
  candidates.sort(
    (left, right) => compareParsedSemver(right.version, left.version),
  );
  const latest = candidates.find((candidate) => !candidate.prerelease)?.release;
  const newest = candidates[0]?.release;
  return {
    ...(latest ? { latest } : {}),
    ...(newest ? { prerelease: newest } : {}),
  };
}

export function selectManagedCodexRelease(
  releases: GithubRelease[],
  assetPlatform: string,
  channel: DesktopUpdateChannel,
): ManagedCodexRelease | undefined {
  return selectManagedCodexReleaseSlots(releases, assetPlatform)[channel];
}

export function selectManagedCodexReleaseFromFeed(
  feed: string,
  assetPlatform: string,
  channel: DesktopUpdateChannel,
): ManagedCodexRelease | undefined {
  if (channel === "latest") {
    // The Atom feed carries tags, not release records: it cannot tell a
    // promoted release from one published for testing, and it lists tags that
    // have no release at all. Serving it to the Latest track would hand an
    // operator exactly the build they opted out of, so the track goes without
    // an update this cycle and keeps the cached runtime.
    return undefined;
  }
  const linkPattern = new RegExp(
    `https://github\\.com/${MANAGED_CODEX_REPOSITORY}/releases/tag/`
      + "(pwragent-v[0-9A-Za-z][0-9A-Za-z.+-]*)",
    "gu",
  );
  const candidates: Array<{ tag: string; version: ParsedSemver }> = [];
  for (const match of feed.matchAll(linkPattern)) {
    const version = parseManagedCodexSemver(match[1]);
    if (isManagedCodexTagEligible(match[1]) && version !== undefined) {
      candidates.push({ tag: match[1], version });
    }
  }
  candidates.sort(
    (left, right) => compareParsedSemver(right.version, left.version),
  );
  const tag = candidates[0]?.tag;
  if (tag !== undefined) {
    const assetName = managedCodexArchiveName(tag, assetPlatform);
    const releaseBase =
      `https://github.com/${MANAGED_CODEX_REPOSITORY}/releases/download/${tag}`;
    return {
      archive: {
        name: assetName,
        url: `${releaseBase}/${assetName}`,
      },
      checksum: {
        name: "SHA256SUMS",
        url: `${releaseBase}/SHA256SUMS`,
      },
      completion: {
        name: MANAGED_CODEX_PUBLICATION_MARKER_NAME,
        url: `${releaseBase}/${MANAGED_CODEX_PUBLICATION_MARKER_NAME}`,
      },
      manifest: {
        name: MANAGED_CODEX_UPDATE_MANIFEST_NAME,
        url: `${releaseBase}/${MANAGED_CODEX_UPDATE_MANIFEST_NAME}`,
      },
      signature: {
        name: MANAGED_CODEX_UPDATE_SIGNATURE_NAME,
        url: `${releaseBase}/${MANAGED_CODEX_UPDATE_SIGNATURE_NAME}`,
      },
      tag,
    };
  }
  return undefined;
}

export function isManagedCodexTagEligible(tag: string): boolean {
  if (!isManagedCodexTag(tag)) {
    return false;
  }
  const candidate = parseManagedCodexSemver(tag);
  const minimum = parseManagedCodexSemver(MANAGED_CODEX_MINIMUM_SIGNED_TAG);
  return Boolean(
    candidate
    && minimum
    && compareParsedSemver(candidate, minimum) >= 0,
  );
}

function readMetadataTag(value: unknown): string | undefined {
  // The same bar the record's own tag is held to. A tag below the first signed
  // release can never be installed, so reporting one as a track's version
  // would offer the operator a build that selecting the track cannot produce.
  return typeof value === "string" && isManagedCodexTagEligible(value)
    ? value
    : undefined;
}

function isManagedCodexTag(tag: string): boolean {
  return (
    /-pwragent\.(0|[1-9][0-9]*)(?:\+[0-9A-Za-z.-]+)?$/u.test(tag)
    && parseManagedCodexSemver(tag) !== undefined
  );
}

function managedCodexArchiveName(tag: string, assetPlatform: string): string {
  const version = tag.slice("pwragent-v".length);
  const extension = assetPlatform === "windows-x86_64" ? "zip" : "tar.gz";
  return `pwragent-codex-${version}-${assetPlatform}.${extension}`;
}

function parseManagedCodexSemver(tag: string): ParsedSemver | undefined {
  const match = /^pwragent-v(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/u.exec(
    tag,
  );
  if (!match) {
    return undefined;
  }
  const core = match.slice(1, 4).map((part) => Number(part));
  if (core.some((part) => !Number.isSafeInteger(part))) {
    return undefined;
  }
  const prerelease = match[4]?.split(".") ?? [];
  if (
    prerelease.some((part) =>
      /^[0-9]+$/u.test(part)
      && /^0[0-9]+$/u.test(part),
    )
  ) {
    return undefined;
  }
  return {
    major: core[0],
    minor: core[1],
    patch: core[2],
    prerelease,
  };
}

function compareParsedSemver(left: ParsedSemver, right: ParsedSemver): number {
  for (const key of ["major", "minor", "patch"] as const) {
    if (left[key] !== right[key]) {
      return left[key] < right[key] ? -1 : 1;
    }
  }
  if (left.prerelease.length === 0 || right.prerelease.length === 0) {
    if (left.prerelease.length === right.prerelease.length) {
      return 0;
    }
    return left.prerelease.length === 0 ? 1 : -1;
  }
  const length = Math.max(left.prerelease.length, right.prerelease.length);
  for (let index = 0; index < length; index += 1) {
    const leftPart = left.prerelease[index];
    const rightPart = right.prerelease[index];
    if (leftPart === undefined || rightPart === undefined) {
      return leftPart === undefined ? -1 : 1;
    }
    if (leftPart === rightPart) {
      continue;
    }
    const leftNumeric = /^[0-9]+$/u.test(leftPart);
    const rightNumeric = /^[0-9]+$/u.test(rightPart);
    if (leftNumeric && rightNumeric) {
      return BigInt(leftPart) < BigInt(rightPart) ? -1 : 1;
    }
    if (leftNumeric !== rightNumeric) {
      return leftNumeric ? -1 : 1;
    }
    return leftPart < rightPart ? -1 : 1;
  }
  return 0;
}

function normalizedAsset(
  asset: GithubReleaseAsset | undefined,
): ManagedCodexRelease["archive"] | undefined {
  if (
    !asset
    || typeof asset.name !== "string"
    || path.basename(asset.name) !== asset.name
    || typeof asset.browser_download_url !== "string"
    || !asset.browser_download_url.startsWith(
      `https://github.com/${MANAGED_CODEX_REPOSITORY}/releases/download/`,
    )
  ) {
    return undefined;
  }
  const digest = typeof asset.digest === "string"
    && /^sha256:[0-9a-f]{64}$/iu.test(asset.digest)
      ? asset.digest.slice("sha256:".length).toLowerCase()
      : undefined;
  return {
    name: asset.name,
    url: asset.browser_download_url,
    ...(digest ? { digest } : {}),
    ...(typeof asset.size === "number" ? { size: asset.size } : {}),
  };
}

async function installRelease(
  rootDir: string,
  release: ManagedCodexRelease,
  now: number,
  options: ManagedCodexRuntimeOptions,
  observed: Pick<
    ManagedCodexMetadata,
    "channel" | "latestTag" | "prereleaseTag"
  >,
  progress: ManagedRuntimeProgressReporter,
): Promise<ManagedCodexRuntime> {
  options.signal?.throwIfAborted();
  await mkdir(rootDir, { recursive: true });
  const stagingRoot = await mkdtemp(path.join(rootDir, ".install-"));
  try {
    const archivePath = path.join(stagingRoot, release.archive.name);
    const checksumPath = path.join(stagingRoot, release.checksum.name);
    const completionPath = path.join(stagingRoot, release.completion.name);
    const manifestPath = path.join(stagingRoot, release.manifest.name);
    const signaturePath = path.join(stagingRoot, release.signature.name);
    // The publisher uploads this marker last. Fetch it first so an Atom feed
    // entry cannot expose a partially uploaded release as installable.
    // The small files are not metered, only the archive: a bar that filled
    // for a few KB of manifest and then restarted would read as a retry.
    const onArchiveBytes = progress.downloading(
      release.tag,
      release.archive.size,
    );
    await downloadFile(
      release.completion.url,
      completionPath,
      options.fetch,
      options.signal,
    );
    await downloadFile(
      release.manifest.url,
      manifestPath,
      options.fetch,
      options.signal,
    );
    await downloadFile(
      release.signature.url,
      signaturePath,
      options.fetch,
      options.signal,
    );
    await downloadFile(
      release.checksum.url,
      checksumPath,
      options.fetch,
      options.signal,
    );
    await downloadFile(
      release.archive.url,
      archivePath,
      options.fetch,
      options.signal,
      onArchiveBytes,
    );
    options.signal?.throwIfAborted();
    progress.verifying(release.tag);
    const completionBytes = await readFile(completionPath);
    const manifestBytes = await readFile(manifestPath);
    const publication = parseManagedCodexPublicationMarker(
      completionBytes,
      release.tag,
    );
    const manifestDigest = sha256Bytes(manifestBytes);
    if (publication.manifestSha256 !== manifestDigest) {
      throw new Error(
        `Managed Codex manifest digest mismatch: expected ${publication.manifestSha256}, got ${manifestDigest}.`,
      );
    }
    const manifest = parseManagedCodexUpdateManifest(
      manifestBytes,
      release.tag,
    );
    if (publication.sourceCommit !== manifest.sourceCommit) {
      throw new Error(
        "Managed Codex publication source commit disagrees with the update manifest.",
      );
    }
    const manifestArtifact = manifest.artifacts.find(
      (artifact) => artifact.file === release.archive.name,
    );
    if (!manifestArtifact) {
      throw new Error(
        `Managed Codex manifest does not contain ${release.archive.name}.`,
      );
    }
    const checksumText = await readFile(checksumPath, "utf8");
    const expected = expectedChecksum(checksumText, release.archive.name);
    if (manifestArtifact.sha256 !== expected) {
      throw new Error(
        `Managed Codex manifest digest disagrees with SHA256SUMS for ${release.archive.name}.`,
      );
    }
    if (release.archive.digest && release.archive.digest !== expected) {
      throw new Error(
        `Release digest disagrees with SHA256SUMS for ${release.archive.name}.`,
      );
    }
    const actual = await sha256(archivePath, options.signal);
    if (actual !== expected) {
      throw new Error(
        `Checksum mismatch for ${release.archive.name}: expected ${expected}, got ${actual}.`,
      );
    }
    const archiveEntry = await stat(archivePath);
    if (archiveEntry.size !== manifestArtifact.size) {
      throw new Error(
        `Managed Codex archive size mismatch for ${release.archive.name}: expected ${manifestArtifact.size}, got ${archiveEntry.size}.`,
      );
    }
    if (
      release.archive.size !== undefined
      && release.archive.size !== manifestArtifact.size
    ) {
      throw new Error(
        `GitHub release size disagrees with the managed Codex manifest for ${release.archive.name}.`,
      );
    }
    const expectedSubjects = Object.fromEntries([
      ...manifest.artifacts.map((artifact) => [
        artifact.file,
        artifact.sha256,
      ]),
      [release.checksum.name, await sha256(checksumPath, options.signal)],
      [release.manifest.name, manifestDigest],
    ]);
    await (
      options.verifySigstoreBundle ?? verifyManagedCodexSigstoreBundle
    )({
      bundlePath: signaturePath,
      expectedSubjects,
      sourceCommit: manifest.sourceCommit,
      tag: release.tag,
      tufCachePath: path.join(rootDir, "tuf"),
    });
    options.signal?.throwIfAborted();

    progress.unpacking(release.tag);
    const extractedRoot = path.join(stagingRoot, "extracted");
    await mkdir(extractedRoot);
    await (options.extractArchive ?? extractArchive)(
      archivePath,
      extractedRoot,
      options.signal,
    );
    options.signal?.throwIfAborted();
    const validationOptions = {
      ...bundleValidationOptions(options),
      tag: release.tag,
    };
    const staged = await validateExtractedBundle(
      extractedRoot,
      validationOptions,
    );
    options.signal?.throwIfAborted();
    progress.activating(release.tag);
    const versionRoot = path.join(rootDir, "versions", release.tag);
    await mkdir(path.dirname(versionRoot), { recursive: true });
    await activateExtractedVersion(
      extractedRoot,
      versionRoot,
      validationOptions,
    );
    options.signal?.throwIfAborted();
    const version = versionForTag(release.tag);
    const metadata: ManagedCodexMetadata = {
      asset: release.archive.name,
      ...observed,
      checkedAt: now,
      installedAt: now,
      repository: MANAGED_CODEX_REPOSITORY,
      schemaVersion: MANAGED_CODEX_METADATA_VERSION,
      sha256: actual,
      tag: release.tag,
      version,
    };
    await writeMetadata(rootDir, metadata);
    return runtimeAtRoot(versionRoot, metadata, staged.platform);
  } finally {
    await rm(stagingRoot, { force: true, recursive: true });
  }
}

async function activateExtractedVersion(
  extractedRoot: string,
  versionRoot: string,
  validationOptions: BundleValidationOptions,
): Promise<void> {
  const displacedRoot = `${versionRoot}.replaced-${process.pid}-${Date.now()}`;
  let displaced = false;
  try {
    try {
      await rename(versionRoot, displacedRoot);
      displaced = true;
    } catch (error) {
      if (!isFileSystemError(error, "ENOENT")) {
        throw error;
      }
    }
    try {
      await rename(extractedRoot, versionRoot);
    } catch (error) {
      if (existsSync(versionRoot)) {
        try {
          await validateExtractedBundle(versionRoot, validationOptions);
          return;
        } catch {
          // Restore the displaced directory below when possible.
        }
      }
      if (displaced && !existsSync(versionRoot)) {
        await rename(displacedRoot, versionRoot);
        displaced = false;
      }
      throw error;
    }
  } finally {
    if (displaced) {
      try {
        await rm(displacedRoot, { force: true, recursive: true });
      } catch (error) {
        managedCodexLog.warn("managed_codex_displaced_cleanup_failed", {
          error: error instanceof Error ? error.message : String(error),
          displacedRoot,
        });
      }
    }
  }
}

function parseManagedCodexPublicationMarker(
  bytes: Buffer,
  tag: string,
): { manifestSha256: string; sourceCommit: string } {
  const marker = parseJsonObject(bytes, "managed Codex publication marker");
  requireExactKeys(marker, [
    "complete",
    "manifest",
    "product",
    "releaseTag",
    "schemaVersion",
    "sourceCommit",
    "version",
  ], "managed Codex publication marker");
  if (
    marker.complete !== true
    || marker.product !== "pwragent-codex"
    || marker.releaseTag !== tag
    || marker.schemaVersion !== 1
    || marker.version !== versionForTag(tag)
    || typeof marker.sourceCommit !== "string"
    || !/^[0-9a-f]{40}$/u.test(marker.sourceCommit)
  ) {
    throw new Error("Managed Codex publication marker is invalid.");
  }
  const manifest = requireJsonObject(
    marker.manifest,
    "managed Codex publication manifest reference",
  );
  requireExactKeys(manifest, [
    "file",
    "sha256",
    "signatureBundle",
    "signatureFormat",
  ], "managed Codex publication manifest reference");
  if (
    manifest.file !== MANAGED_CODEX_UPDATE_MANIFEST_NAME
    || manifest.signatureBundle !== MANAGED_CODEX_UPDATE_SIGNATURE_NAME
    || manifest.signatureFormat !== "sigstore-bundle-v0.3"
    || typeof manifest.sha256 !== "string"
    || !/^[0-9a-f]{64}$/u.test(manifest.sha256)
  ) {
    throw new Error(
      "Managed Codex publication marker has an invalid manifest reference.",
    );
  }
  return {
    manifestSha256: manifest.sha256,
    sourceCommit: marker.sourceCommit,
  };
}

function parseManagedCodexUpdateManifest(
  bytes: Buffer,
  tag: string,
): ManagedCodexUpdateManifest {
  const manifest = parseJsonObject(bytes, "managed Codex update manifest");
  requireExactKeys(manifest, [
    "artifacts",
    "capabilities",
    "product",
    "releaseTag",
    "schemaVersion",
    "source",
    "version",
  ], "managed Codex update manifest");
  if (
    manifest.product !== "pwragent-codex"
    || manifest.releaseTag !== tag
    || manifest.schemaVersion !== 1
    || manifest.version !== versionForTag(tag)
  ) {
    throw new Error("Managed Codex update manifest identity is invalid.");
  }
  const source = requireJsonObject(
    manifest.source,
    "managed Codex update manifest source",
  );
  requireExactKeys(source, ["commit", "repository"], "managed Codex source");
  if (
    source.repository !== MANAGED_CODEX_REPOSITORY
    || typeof source.commit !== "string"
    || !/^[0-9a-f]{40}$/u.test(source.commit)
  ) {
    throw new Error("Managed Codex update manifest source is invalid.");
  }

  const capabilities = requireJsonObject(
    manifest.capabilities,
    "managed Codex update manifest capabilities",
  );
  requireExactKeys(capabilities, [
    "codeModeOutputReducer",
    "pwrdrvrTokenMiser",
  ], "managed Codex capabilities");
  const reducer = requireJsonObject(
    capabilities.codeModeOutputReducer,
    "managed Codex output reducer capability",
  );
  requireExactKeys(reducer, [
    "intentContextVersion",
    "protocolVersion",
  ], "managed Codex output reducer capability");
  const tokenMiser = requireJsonObject(
    capabilities.pwrdrvrTokenMiser,
    "managed Codex Token Miser capability",
  );
  requireExactKeys(tokenMiser, ["identity", "version"],
    "managed Codex Token Miser capability");
  if (
    reducer.protocolVersion !== 1
    || reducer.intentContextVersion !== 1
    || tokenMiser.identity !== "pwrdrvr.pwragent.token-miser"
    || tokenMiser.version !== 1
  ) {
    throw new Error("Managed Codex update manifest capabilities are invalid.");
  }

  if (
    !Array.isArray(manifest.artifacts)
    || manifest.artifacts.length !== MANAGED_CODEX_ARTIFACT_TARGETS.length
  ) {
    throw new Error(
      "Managed Codex update manifest must contain exactly five artifacts.",
    );
  }
  const version = versionForTag(tag);
  const targetsByPlatform = new Map<
    string,
    (typeof MANAGED_CODEX_ARTIFACT_TARGETS)[number]
  >(
    MANAGED_CODEX_ARTIFACT_TARGETS.map((target) => [target.platform, target]),
  );
  const seenPlatforms = new Set<string>();
  const artifacts = manifest.artifacts.map((value, index) => {
    const artifact = requireJsonObject(
      value,
      `managed Codex artifact ${index + 1}`,
    );
    requireExactKeys(artifact, [
      "arch",
      "archiveType",
      "file",
      "os",
      "platform",
      "sha256",
      "size",
      "target",
    ], `managed Codex artifact ${index + 1}`);
    const target = typeof artifact.platform === "string"
      ? targetsByPlatform.get(artifact.platform)
      : undefined;
    const size = typeof artifact.size === "number"
      ? artifact.size
      : Number.NaN;
    if (
      !target
      || seenPlatforms.has(target.platform)
      || artifact.arch !== target.arch
      || artifact.archiveType !== target.archiveType
      || artifact.os !== target.os
      || artifact.target !== target.target
      || artifact.file !==
        `pwragent-codex-${version}-${target.platform}.${target.archiveType}`
      || typeof artifact.sha256 !== "string"
      || !/^[0-9a-f]{64}$/u.test(artifact.sha256)
      || !Number.isSafeInteger(size)
      || size <= 0
      || size > MANAGED_CODEX_MAX_ARCHIVE_BYTES
    ) {
      throw new Error(
        `Managed Codex update manifest artifact ${index + 1} is invalid.`,
      );
    }
    seenPlatforms.add(target.platform);
    return {
      arch: target.arch,
      archiveType: target.archiveType,
      file: artifact.file,
      os: target.os,
      platform: target.platform,
      sha256: artifact.sha256,
      size,
      target: target.target,
    } satisfies ManagedCodexManifestArtifact;
  });
  if (seenPlatforms.size !== MANAGED_CODEX_ARTIFACT_TARGETS.length) {
    throw new Error(
      "Managed Codex update manifest does not cover every required platform.",
    );
  }
  return { artifacts, sourceCommit: source.commit };
}

async function verifyManagedCodexSigstoreBundle(
  params: ManagedCodexSigstoreVerification,
): Promise<void> {
  const bundle = parseJsonObject(
    await readFile(params.bundlePath),
    "managed Codex Sigstore bundle",
  );
  if (
    bundle.mediaType !== "application/vnd.dev.sigstore.bundle.v0.3+json"
    || "messageSignature" in bundle
    || !("dsseEnvelope" in bundle)
  ) {
    throw new Error(
      "Managed Codex signature must be a Sigstore v0.3 DSSE bundle.",
    );
  }
  const workflowIdentity =
    `https://github.com/${MANAGED_CODEX_REPOSITORY}/.github/workflows/`
    + `pwragent-release.yml@refs/tags/${params.tag}`;
  await mkdir(params.tufCachePath, { recursive: true });
  // Loaded here, not at module scope: sigstore and its TUF client cost ~50 ms
  // to load cold, on every owner start, for a check that runs only on install.
  const { verify: verifySigstore } = await import("sigstore");
  await verifySigstore(bundle as SigstoreBundle, {
    certificateIdentityURI: `^${escapeRegularExpression(workflowIdentity)}$`,
    certificateIssuer: "https://token.actions.githubusercontent.com",
    certificateOIDs: {
      // sigstore-js 5 compares policy bytes directly. Fulcio's newer v2
      // extensions wrap these values as DER UTF8String values, while the
      // parallel v1 extensions contain the raw bytes that the verifier API
      // accepts. Pin the same GitHub claims through their v1 OIDs.
      "1.3.6.1.4.1.57264.1.2": "push",
      "1.3.6.1.4.1.57264.1.3": params.sourceCommit,
      "1.3.6.1.4.1.57264.1.5": MANAGED_CODEX_REPOSITORY,
      "1.3.6.1.4.1.57264.1.6": `refs/tags/${params.tag}`,
    },
    ctLogThreshold: 1,
    tlogThreshold: 1,
    tufCachePath: params.tufCachePath,
  });

  const envelope = requireJsonObject(
    bundle.dsseEnvelope,
    "managed Codex Sigstore DSSE envelope",
  );
  if (
    envelope.payloadType !== "application/vnd.in-toto+json"
    || typeof envelope.payload !== "string"
  ) {
    throw new Error("Managed Codex Sigstore DSSE envelope is invalid.");
  }
  const statement = parseJsonObject(
    Buffer.from(envelope.payload, "base64"),
    "managed Codex provenance statement",
  );
  requireExactKeys(statement, [
    "_type",
    "predicate",
    "predicateType",
    "subject",
  ], "managed Codex provenance statement");
  if (
    statement._type !== "https://in-toto.io/Statement/v1"
    || statement.predicateType !== "https://slsa.dev/provenance/v1"
  ) {
    throw new Error("Managed Codex provenance statement type is invalid.");
  }
  requireJsonObject(statement.predicate, "managed Codex provenance predicate");
  const expectedNames = Object.keys(params.expectedSubjects).sort();
  if (
    !Array.isArray(statement.subject)
    || statement.subject.length !== expectedNames.length
  ) {
    throw new Error("Managed Codex provenance subjects are incomplete.");
  }
  const actualSubjects = new Map<string, string>();
  for (const value of statement.subject) {
    const subject = requireJsonObject(value, "managed Codex provenance subject");
    requireExactKeys(subject, ["digest", "name"],
      "managed Codex provenance subject");
    const digest = requireJsonObject(
      subject.digest,
      "managed Codex provenance subject digest",
    );
    requireExactKeys(digest, ["sha256"],
      "managed Codex provenance subject digest");
    if (
      typeof subject.name !== "string"
      || path.basename(subject.name) !== subject.name
      || typeof digest.sha256 !== "string"
      || !/^[0-9a-f]{64}$/u.test(digest.sha256)
      || actualSubjects.has(subject.name)
    ) {
      throw new Error("Managed Codex provenance subject is invalid.");
    }
    actualSubjects.set(subject.name, digest.sha256);
  }
  for (const name of expectedNames) {
    if (actualSubjects.get(name) !== params.expectedSubjects[name]) {
      throw new Error(`Managed Codex provenance digest mismatch for ${name}.`);
    }
  }
}

function parseJsonObject(bytes: Buffer, label: string): Record<string, unknown> {
  try {
    return requireJsonObject(JSON.parse(bytes.toString("utf8")), label);
  } catch (error) {
    if (error instanceof SyntaxError) {
      throw new Error(`${label} is not valid JSON.`, { cause: error });
    }
    throw error;
  }
}

function requireJsonObject(
  value: unknown,
  label: string,
): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`${label} must be a JSON object.`);
  }
  return value as Record<string, unknown>;
}

function requireExactKeys(
  value: Record<string, unknown>,
  keys: string[],
  label: string,
): void {
  const actual = Object.keys(value).sort();
  const expected = [...keys].sort();
  if (
    actual.length !== expected.length
    || actual.some((key, index) => key !== expected[index])
  ) {
    throw new Error(`${label} has an unsupported schema.`);
  }
}

function escapeRegularExpression(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
}

function sha256Bytes(bytes: Buffer): string {
  return createHash("sha256").update(bytes).digest("hex");
}

async function downloadFile(
  url: string,
  targetPath: string,
  fetchOverride: typeof globalThis.fetch | undefined,
  signal?: AbortSignal,
  onBytes?: (chunkBytes: number) => void,
): Promise<void> {
  const fetchSignal = managedCodexFetchSignal(signal);
  const response = await (fetchOverride ?? globalThis.fetch)(url, {
    headers: { "User-Agent": "PwrAgent-managed-codex-runtime" },
    redirect: "follow",
    signal: fetchSignal,
  });
  if (!response.ok || !response.body) {
    throw new Error(`Download failed with HTTP ${response.status} for ${url}.`);
  }
  const contentLength = Number(response.headers.get("content-length"));
  if (
    Number.isFinite(contentLength)
    && contentLength > MANAGED_CODEX_MAX_ARCHIVE_BYTES
  ) {
    throw new Error(`Download exceeds the managed Codex size limit: ${url}.`);
  }
  let received = 0;
  const limiter = new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      received += chunk.length;
      if (received > MANAGED_CODEX_MAX_ARCHIVE_BYTES) {
        callback(
          new Error(`Download exceeds the managed Codex size limit: ${url}.`),
        );
        return;
      }
      onBytes?.(chunk.length);
      callback(null, chunk);
    },
  });
  const body = Readable.fromWeb(
    response.body as unknown as NodeReadableStream<Uint8Array>,
  );
  await pipeline(
    body,
    limiter,
    createWriteStream(targetPath, { flags: "wx" }),
    { signal: fetchSignal },
  );
}

async function extractArchive(
  archivePath: string,
  targetDir: string,
  signal?: AbortSignal,
): Promise<void> {
  const tar = process.platform === "win32" ? "tar.exe" : "tar";
  await execFile(tar, ["-xf", archivePath, "-C", targetDir], {
    signal,
    timeout: MANAGED_CODEX_FETCH_TIMEOUT_MS,
  });
}

function managedCodexFetchSignal(signal?: AbortSignal): AbortSignal {
  const timeoutSignal = AbortSignal.timeout(MANAGED_CODEX_FETCH_TIMEOUT_MS);
  return signal
    ? AbortSignal.any([signal, timeoutSignal])
    : timeoutSignal;
}

async function validateExtractedBundle(
  directory: string,
  options: BundleValidationOptions,
): Promise<{ platform: NodeJS.Platform }> {
  const startedAt = performance.now();
  const executableNames = managedCodexExecutableNames(options.platform);
  const requiredFiles = [
    ...executableNames,
    "LICENSE",
    "NOTICE",
    "PWRAGENT-BUILD.txt",
  ].map((entry) => path.join(directory, entry));
  const realDirectory = await realpath(directory);
  for (const requiredFile of requiredFiles) {
    const entry = await lstat(requiredFile);
    const realFile = await realpath(requiredFile);
    if (
      !entry.isFile()
      || (
        realFile !== realDirectory
        && !realFile.startsWith(`${realDirectory}${path.sep}`)
      )
    ) {
      throw new Error(
        `Managed Codex bundle entry is not a file: ${requiredFile}.`,
      );
    }
  }

  const executablePaths = executableNames.map((entry) =>
    path.join(directory, entry),
  );
  // Windows cannot set POSIX execute bits. On ReFS even a redundant chmod
  // advances ctime and invalidates the saved version proof.
  if (options.platform !== "win32" && process.platform !== "win32") {
    await Promise.all(executablePaths.map(async (command) => {
      if (((await stat(command)).mode & 0o7777) !== 0o755) {
        await chmod(command, 0o755);
      }
    }));
  }
  managedCodexLog.info("managed Codex bundle files checked", {
    durationMs: Math.round(performance.now() - startedAt),
  });
  if (options.validation === "install" && options.platform === "darwin") {
    const entitlementsStartedAt = performance.now();
    await (
      options.verifyMacosCodeModeHostEntitlements
      ?? verifyMacosCodeModeHostJitEntitlements
    )(path.join(directory, "codex-code-mode-host"));
    managedCodexLog.info("managed Codex entitlements checked", {
      durationMs: Math.round(performance.now() - entitlementsStartedAt),
    });
  }
  if (
    options.validation === "install"
    && options.requirePlatformSignature
    && (options.platform === "darwin" || options.platform === "win32")
  ) {
    const verify = options.verifyPlatformSignature
      ?? verifyMatchingPlatformSignature;
    for (const command of executablePaths) {
      const signatureStartedAt = performance.now();
      await verify(command, options.applicationCommand, options.platform);
      managedCodexLog.info("managed Codex signature checked", {
        executable: path.basename(command),
        durationMs: Math.round(performance.now() - signatureStartedAt),
      });
    }
  }

  const expectedVersion = versionForTag(options.tag);
  const banners = expectedCodexVersionBanners(options.platform, expectedVersion);
  // Every download verifies Sigstore provenance and archive hashes before
  // extraction, including development installs. Installation also checks
  // entitlements and, when required, the platform signer before publishing
  // managed-release.json. Reuse trusts that receipt-time verification and checks
  // file containment and the version fingerprint without platform tools.
  const validationPath = path.join(directory, ".pwragent-version-validation.json");
  const fingerprint = JSON.stringify({
    schemaVersion: 1,
    tag: options.tag,
    platform: options.platform,
    files: await Promise.all(requiredFiles.map(async (file) => {
      const entry = await stat(file, { bigint: true });
      return [path.basename(file), entry.dev, entry.ino, entry.size,
        entry.mtimeNs, entry.ctimeNs, entry.mode].map(String);
    })),
  });
  const cachedFingerprint = options.validation === "reuse"
    ? await readFile(validationPath, "utf8").catch(() => undefined)
    : undefined;
  const reusedVersions = cachedFingerprint === fingerprint;
  for (const [name, banner] of reusedVersions ? [] : banners) {
    const command = path.join(directory, name);
    const versionStartedAt = performance.now();
    const output = options.probeVersion
      ? await options.probeVersion(command)
      : await readVersionOutput(command);
    managedCodexLog.info("managed Codex version probed", {
      executable: name,
      durationMs: Math.round(performance.now() - versionStartedAt),
      matchesExpected: output.trim() === banner,
    });
    if (output.trim() !== banner) {
      throw new Error(
        `Managed Codex executable ${name} reported ${JSON.stringify(output.trim())}; expected ${JSON.stringify(banner)}.`,
      );
    }
  }
  if (!reusedVersions) {
    const temporaryPath = `${validationPath}.${randomUUID()}.tmp`;
    try {
      await writeFile(temporaryPath, fingerprint, { flag: "wx" });
      await rename(temporaryPath, validationPath);
    } catch {
      // A read-only bundle is usable; it simply cannot retain this optimization.
      await rm(temporaryPath, { force: true }).catch(() => undefined);
    }
  }
  managedCodexLog.info("managed Codex bundle validated", {
    reusedVersions,
    durationMs: Math.round(performance.now() - startedAt),
  });
  return { platform: options.platform };
}

function managedCodexExecutableNames(platform: NodeJS.Platform): string[] {
  const suffix = platform === "win32" ? ".exe" : "";
  return [
    `codex${suffix}`,
    `codex-app-server${suffix}`,
    `codex-code-mode-host${suffix}`,
    ...(platform === "win32"
      ? ["codex-windows-sandbox-setup.exe", "codex-command-runner.exe"]
      : []),
  ];
}

function expectedCodexVersionBanners(
  platform: NodeJS.Platform,
  version: string,
): Array<[string, string]> {
  const suffix = platform === "win32" ? ".exe" : "";
  return [
    [`codex${suffix}`, `codex-cli ${version}`],
    [`codex-app-server${suffix}`, `codex-app-server ${version}`],
    [`codex-code-mode-host${suffix}`, `codex-code-mode-host ${version}`],
  ];
}

function runtimeAtRoot(
  versionRoot: string,
  metadata: ManagedCodexMetadata,
  platform: NodeJS.Platform,
): ManagedCodexRuntime {
  const suffix = platform === "win32" ? ".exe" : "";
  return {
    appServerCommand: path.join(versionRoot, `codex-app-server${suffix}`),
    codeModeHostCommand: path.join(
      versionRoot,
      `codex-code-mode-host${suffix}`,
    ),
    command: path.join(versionRoot, `codex${suffix}`),
    metadata,
  };
}

function bundleValidationOptions(
  options: ManagedCodexRuntimeOptions,
): Omit<BundleValidationOptions, "tag"> {
  return {
    validation: "install",
    applicationCommand: options.applicationCommand ?? process.execPath,
    platform: options.platform ?? process.platform,
    ...(options.probeVersion ? { probeVersion: options.probeVersion } : {}),
    requirePlatformSignature: options.requirePlatformSignature === true,
    ...(options.verifyMacosCodeModeHostEntitlements
      ? {
          verifyMacosCodeModeHostEntitlements:
            options.verifyMacosCodeModeHostEntitlements,
        }
      : {}),
    ...(options.verifyPlatformSignature
      ? { verifyPlatformSignature: options.verifyPlatformSignature }
      : {}),
  };
}

async function readVersionOutput(command: string): Promise<string> {
  const version = await execFile(command, ["--version"], { timeout: 20_000 });
  return `${version.stdout ?? ""}\n${version.stderr ?? ""}`;
}

function expectedChecksum(checksumText: string, assetName: string): string {
  for (const line of checksumText.split(/\r?\n/u)) {
    const match = /^([0-9a-fA-F]{64})\s+\*?(.+)$/u.exec(line.trim());
    if (match?.[2] === assetName) {
      return match[1].toLowerCase();
    }
  }
  throw new Error(`SHA256SUMS does not contain ${assetName}.`);
}

async function sha256(
  filePath: string,
  signal?: AbortSignal,
): Promise<string> {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(filePath)) {
    signal?.throwIfAborted();
    hash.update(chunk);
  }
  return hash.digest("hex");
}

async function readCachedRuntime(
  rootDir: string,
  options: ManagedCodexRuntimeOptions,
): Promise<ManagedCodexRuntime | undefined> {
  const channel = options.channel ?? MANAGED_CODEX_BUILD_CHANNEL_DEFAULT;
  const [tracked, shared] = await Promise.all([
    readRuntimeReceiptMetadata(rootDir, trackReceiptName(channel)),
    readRuntimeReceiptMetadata(rootDir, "managed-release.json"),
  ]);
  // An older PwrAgent can write a newer shared receipt for this track. Use
  // the most recently checked selection, which may be a version downgrade.
  const sharedIsNewer = shared?.channel === channel
    && typeof shared.checkedAt === "number"
    && typeof tracked?.checkedAt === "number"
    && shared.checkedAt > tracked.checkedAt;
  const [preferred, fallback] = sharedIsNewer ? [shared, tracked] : [tracked, shared];
  return await validateRuntimeReceipt(rootDir, preferred, options)
    ?? await validateRuntimeReceipt(rootDir, fallback, options);
}

async function readRuntimeReceiptMetadata(
  rootDir: string,
  receipt: string,
): Promise<Partial<ManagedCodexMetadata> | undefined> {
  try {
    const metadata = JSON.parse(
      await readFile(path.join(rootDir, receipt), "utf8"),
    ) as Partial<ManagedCodexMetadata> | null;
    return metadata ?? undefined;
  } catch {
    return undefined;
  }
}

async function readRuntimeReceipt(
  rootDir: string,
  receipt: string,
  options: ManagedCodexRuntimeOptions,
  expectedTag?: string,
): Promise<ManagedCodexRuntime | undefined> {
  const metadata = await readRuntimeReceiptMetadata(rootDir, receipt);
  return await validateRuntimeReceipt(rootDir, metadata, options, expectedTag);
}

async function validateRuntimeReceipt(
  rootDir: string,
  metadata: Partial<ManagedCodexMetadata> | undefined,
  options: ManagedCodexRuntimeOptions,
  expectedTag?: string,
): Promise<ManagedCodexRuntime | undefined> {
  try {
    if (
      metadata?.schemaVersion !== MANAGED_CODEX_METADATA_VERSION
      || metadata.repository !== MANAGED_CODEX_REPOSITORY
      || typeof metadata.tag !== "string"
      || !isManagedCodexTagEligible(metadata.tag)
      || (expectedTag !== undefined && metadata.tag !== expectedTag)
      || typeof metadata.asset !== "string"
      || typeof metadata.sha256 !== "string"
      || typeof metadata.checkedAt !== "number"
      || typeof metadata.installedAt !== "number"
      || metadata.version !== versionForTag(metadata.tag)
    ) {
      return undefined;
    }
    const platform = options.platform ?? process.platform;
    const assetPlatform = managedCodexAssetPlatform(
      platform,
      options.arch ?? process.arch,
    );
    if (
      !assetPlatform
      || metadata.asset !== managedCodexArchiveName(metadata.tag, assetPlatform)
    ) {
      return undefined;
    }
    const versionRoot = path.join(rootDir, "versions", metadata.tag);
    await validateExtractedBundle(versionRoot, {
      ...bundleValidationOptions(options),
      validation: "reuse",
      tag: metadata.tag,
    });
    // The track fields arrived after the first shipped format, so a bundle
    // installed by an older build carries none of them. They are reporting
    // detail, never a reason to reject an otherwise valid install: drop a
    // field that does not parse and keep the record.
    return runtimeAtRoot(
      versionRoot,
      {
        ...(metadata as ManagedCodexMetadata),
        channel: parseDesktopUpdateChannel(metadata.channel),
        latestTag: readMetadataTag(metadata.latestTag),
        prereleaseTag: readMetadataTag(metadata.prereleaseTag),
      },
      platform,
    );
  } catch {
    return undefined;
  }
}

async function activateRuntime(
  rootDir: string,
  runtime: ManagedCodexRuntime,
  options: ManagedCodexRuntimeOptions,
): Promise<ManagedCodexRuntime> {
  const startedAt = performance.now();
  try {
    await markRuntimeInUse(rootDir, runtime.command);
    await pruneSupersededVersions(
      rootDir,
      runtime.metadata.tag,
      options.isProcessAlive ?? isProcessAlive,
    );
  } catch (error) {
    managedCodexLog.warn("managed_codex_runtime_prune_failed", {
      error: error instanceof Error ? error.message : String(error),
      tag: runtime.metadata.tag,
    });
  } finally {
    managedCodexLog.info("managed Codex runtime activation completed", {
      durationMs: Math.round(performance.now() - startedAt),
    });
  }
  return runtime;
}

export async function retainManagedCodexCommand(
  command: string,
  options: ManagedCodexRuntimeOptions = {},
): Promise<void> {
  const rootDir = options.rootDir ?? managedCodexRoot();
  const versionRoot = path.dirname(command);
  if (path.dirname(versionRoot) !== path.join(rootDir, "versions")) return;
  // Check the installed bundle's metadata and required files before retaining
  // it. Signature and entitlement verification belong to installation.
  const runtime = options.channel
    ? await readCachedRuntime(rootDir, options)
    : await readRuntimeReceipt(rootDir, "managed-release.json", options);
  if (!runtime || runtime.command !== command) {
    throw new Error("Cached managed Codex selection is no longer valid");
  }
  await markRuntimeInUse(rootDir, command);
}

async function markRuntimeInUse(
  rootDir: string,
  command: string,
): Promise<void> {
  const markerPath = path.join(
    path.dirname(command),
    `.pwragent-use-${process.pid}`,
  );
  if (
    markedRuntimeCommands.get(rootDir) === command
    && existsSync(markerPath)
  ) {
    return;
  }
  await writeFile(markerPath, `${Date.now()}\n`);
  markedRuntimeCommands.set(rootDir, command);
}

async function pruneSupersededVersions(
  rootDir: string,
  currentTag: string,
  processAlive: (pid: number) => boolean,
): Promise<void> {
  const versionsRoot = path.join(rootDir, "versions");
  const entries = await readdir(versionsRoot, { withFileTypes: true });
  const trackTags = await Promise.all(
    (["latest", "prerelease"] as const).map(async (channel) => {
      const metadata = await readRuntimeReceiptMetadata(rootDir, trackReceiptName(channel));
      return readMetadataTag(metadata?.tag);
    }),
  );
  const superseded = entries
    .filter((entry) =>
      entry.isDirectory()
      && entry.name !== currentTag
      && isManagedCodexTag(entry.name),
    )
    .sort((left, right) => {
      const leftVersion = parseManagedCodexSemver(left.name);
      const rightVersion = parseManagedCodexSemver(right.name);
      if (!leftVersion || !rightVersion) {
        return 0;
      }
      return compareParsedSemver(rightVersion, leftVersion);
    });
  const compatibilityTag = superseded[0]?.name;
  for (const entry of superseded) {
    const versionRoot = path.join(versionsRoot, entry.name);
    const active = await hasActiveRuntimeMarker(versionRoot, processAlive);
    if (active || entry.name === compatibilityTag || trackTags.includes(entry.name)) {
      continue;
    }
    try {
      await rm(versionRoot, { force: true, recursive: true });
    } catch (error) {
      managedCodexLog.warn("managed_codex_version_prune_failed", {
        error: error instanceof Error ? error.message : String(error),
        tag: entry.name,
      });
    }
  }
}

export async function hasActiveRuntimeMarker(
  versionRoot: string,
  processAlive: (pid: number) => boolean,
): Promise<boolean> {
  const entries = await readdir(versionRoot, { withFileTypes: true });
  let active = false;
  for (const entry of entries) {
    const match = entry.isFile()
      ? /^\.pwragent-use-([1-9][0-9]*)$/u.exec(entry.name)
      : undefined;
    if (!match) {
      continue;
    }
    const pid = Number(match[1]);
    if (
      Number.isSafeInteger(pid)
      && (pid === process.pid || processAlive(pid))
    ) {
      active = true;
      continue;
    }
    await rm(path.join(versionRoot, entry.name), { force: true });
  }
  return active;
}

export function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return isFileSystemError(error, "EPERM");
  }
}

function isFileSystemError(error: unknown, code: string): boolean {
  return error instanceof Error && "code" in error && error.code === code;
}

async function writeMetadata(
  rootDir: string,
  metadata: ManagedCodexMetadata,
): Promise<void> {
  await mkdir(rootDir, { recursive: true });
  if (metadata.channel) {
    await writeRuntimeReceipt(rootDir, trackReceiptName(metadata.channel), metadata);
  }
  // Older PwrAgent versions still read the last activated build here.
  await writeRuntimeReceipt(rootDir, "managed-release.json", metadata);
}

function trackReceiptName(channel: DesktopUpdateChannel): string {
  return `managed-release.${channel}.json`;
}

async function writeRuntimeReceipt(
  rootDir: string,
  receipt: string,
  metadata: ManagedCodexMetadata,
  preserveExisting = false,
): Promise<void> {
  const destination = path.join(rootDir, receipt);
  const temporaryPath = path.join(rootDir, `.${receipt}-${randomUUID()}.tmp`);
  await writeFile(temporaryPath, `${JSON.stringify(metadata, null, 2)}\n`, {
    flag: "wx",
  });
  try {
    if (preserveExisting) {
      // Publish the legacy receipt only if another profile has yet to do so.
      await link(temporaryPath, destination);
    } else {
      await rename(temporaryPath, destination);
    }
  } catch (error) {
    if (!preserveExisting || !isFileSystemError(error, "EEXIST")) throw error;
  } finally {
    await rm(temporaryPath, { force: true });
  }
}

function versionForTag(tag: string): string {
  return tag.slice("pwragent-v".length);
}

export function managedCodexAssetPlatform(
  platform: NodeJS.Platform,
  arch: NodeJS.Architecture,
): string | undefined {
  if (platform === "darwin" && arch === "arm64") {
    return "macos-aarch64";
  }
  if (platform === "darwin" && arch === "x64") {
    return "macos-x86_64";
  }
  if (platform === "linux" && arch === "x64") {
    return "linux-x86_64";
  }
  if (platform === "linux" && arch === "arm64") {
    return "linux-aarch64";
  }
  if (platform === "win32" && arch === "x64") {
    return "windows-x86_64";
  }
  return undefined;
}
