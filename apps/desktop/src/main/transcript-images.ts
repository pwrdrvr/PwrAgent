import {
  mainBoundaryTripwire,
  type BoundaryTripwireRegistry,
} from "@pwragent/shared/boundary-tripwire";
import { buildCodexImageGenerationDetail } from "@pwragent/shared/codex-protocol-items";
import {
  assertNever,
  codexToolResultImageParts,
  isLegacyPwrSnapMediaUrl,
  isPwrSnapResourceUri,
  MAX_TRANSCRIPT_IMAGE_BYTES,
  normalizeRenderableDynamicToolImageUrl,
  normalizeSafeToolImageUrl,
  parseTranscriptImageUrl,
  TRANSCRIPT_IMAGE_PROTOCOL_SCHEME,
} from "@pwragent/shared/transcript-image-sources";
import {
  extractInlineMarkdownDestination,
  isWindowsFilesystemPath,
} from "@pwragent/shared/path-display";
import { fromMarkdown } from "mdast-util-from-markdown";
import { encodeTranscriptImagePreview } from "./transcript-image-preview";
import { renderCodexInlineDirectives } from "@pwragent/shared/codex-inline-directives";
import { splitFileLineSuffix } from "@pwragent/shared/transcript-file-reference";
import type { AgentEvent } from "@pwragent/shared/contracts/agent";
import type {
  AppServerBackendKind,
  AppServerReadThreadResponse,
  AppServerThreadEntry,
  AppServerThreadImagePart,
  AppServerThreadMessage,
  AppServerThreadMessageEntry,
  AppServerThreadMessagePart,
  AppServerTurnInputItem,
} from "@pwragent/shared/contracts/normalized-app-server";
import type { FederationInstanceId } from "@pwragent/shared/contracts/federation";
import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { copyFile, link, mkdir, readFile, readdir, realpath, rename, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { resolveActiveProfilePath, resolvePwragentRoot } from "./profile";
import type { PwrSnapMediaRead } from "./mcp-connections/pwrsnap-media-links";
import { resolveDefaultCodexHome } from "@pwrdrvr/codex-discovery";
import { existingThreadAssetAlias, isThreadAssetPath, storeThreadAsset, type ThreadAssetOwner } from "./app-server/thread-assets";
import { createCachedImageDimensionReader, type ImageDimensionReader, type ImageDimensions } from "./image-dimensions";
import {
  checkHostFilePathSafety,
  isAllowedPwrAgentProfileImagePath,
  isNetworkUncPrefix,
  isWslUncPrefix,
  openSafeRegularFile,
  readSafeRegularFileBounded,
  readSafeRegularFilePrefix,
  resolveCanonicalPwragentRoots,
  SafeFileReadError,
} from "./host-path-safety";
import {
  isValidImageContentForMimeType,
  RASTER_HEADER_PROBE_BYTES,
  SVG_HEADER_PROBE_BYTES,
} from "./image-content-validation";

export { TRANSCRIPT_IMAGE_PROTOCOL_SCHEME };

const IMAGE_MIME_TYPES = new Map<string, string>([
  [".avif", "image/avif"],
  [".bmp", "image/bmp"],
  [".gif", "image/gif"],
  [".jpeg", "image/jpeg"],
  [".jpg", "image/jpeg"],
  [".png", "image/png"],
  [".svg", "image/svg+xml"],
  [".webp", "image/webp"],
]);

const ALLOWED_FEDERATED_IMAGE_MIME_TYPES = new Set<string>(IMAGE_MIME_TYPES.values());
const MAX_FEDERATED_IMAGE_BASE64_CHARS = Math.ceil(MAX_TRANSCRIPT_IMAGE_BYTES / 3) * 4 + 64;

const DATA_IMAGE_EXTENSIONS = new Map<string, string>([
  ["image/avif", "avif"],
  ["image/bmp", "bmp"],
  ["image/gif", "gif"],
  ["image/jpeg", "jpg"],
  ["image/jpg", "jpg"],
  ["image/png", "png"],
  ["image/svg+xml", "svg"],
  ["image/webp", "webp"],
]);

const ANTIGRAVITY_BRAIN_ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/u;

/**
 * Antigravity stores per-conversation artifacts and screenshots in
 * `~/.gemini/antigravity-cli/brain/<id>`. Scope strictly to this thread's
 * own session id(s) so one thread can never read another thread's brain.
 */
export function antigravityThreadBrainRoots(params: {
  backend: AppServerBackendKind;
  threadId: string;
  agentSessionId?: string;
  homeDir?: string;
}): string[] {
  if (params.backend !== "acp:antigravity") {
    return [];
  }
  const homeDir = params.homeDir ?? os.homedir();
  const ids = new Set<string>();
  for (const candidate of [params.threadId, params.agentSessionId]) {
    if (candidate && ANTIGRAVITY_BRAIN_ID_PATTERN.test(candidate)) {
      ids.add(candidate);
    }
  }
  return [...ids].map((id) =>
    path.resolve(homeDir, ".gemini", "antigravity-cli", "brain", id),
  );
}

const PWRSNAP_SESSION_ENDED_REASON =
  "PwrSnap image unavailable. The PwrSnap session that returned it has ended.";
const PWRSNAP_READ_FAILED_REASON = "PwrSnap could not provide this image.";
const LEGACY_PWRSNAP_MEDIA_REASON =
  "PwrSnap image unavailable. It used a link that PwrSnap 1.3 no longer serves.";

export type TranscriptImageProtocolOptions = {
  /** Extra local roots approved for the current thread's Markdown image links. */
  additionalAllowedRoots?: readonly string[];
  env?: NodeJS.ProcessEnv;
  homeDir?: string;
};

export type FederatedTranscriptImageRequest = {
  instanceId: FederationInstanceId;
  url: string;
  /** Ask the owner for a copy scaled to the inline frame. */
  preview?: true;
};

export type FederatedTranscriptImageResponse = {
  dataBase64: string;
  mimeType: string;
  /** Set when these bytes are a scaled preview rather than the original. */
  preview?: true;
};

export type TranscriptImageProtocolInstallOptions = {
  resolveFederatedImage?: (
    request: FederatedTranscriptImageRequest,
  ) => Promise<FederatedTranscriptImageResponse>;
};

export type TranscriptImageMaterializationOptions = {
  /** Linked project/worktree roots approved for this thread's Markdown image links. */
  approvedLocalImageRoots?: readonly string[];
  /** Agent-authored screenshots commonly live in the OS temporary directories. */
  includeTemporaryImageRoots?: boolean;
  /** Lazily resolves approved roots only when the transcript contains a Markdown image link. */
  resolveApprovedLocalImageRoots?: () => Promise<readonly string[]>;
  /**
   * The thread's working directory. A relative Markdown image link such as
   * `[graph](target/burst.svg)` resolves against it, as relative file links do.
   */
  resolveRelativeImageLinkBase?: () => Promise<string | undefined>;
};

export type TranscriptImageMaterializerDependencies = {
  retainLocalImage?: (sourcePath: string, owner: ThreadAssetOwner) => Promise<string | undefined>;
  /**
   * The bytes of a `pwrsnap://` link, through the live PwrSnap MCP session
   * that returned it to this thread. Never opens a session.
   */
  readPwrSnapMedia: (request: {
    backend: AppServerBackendKind;
    threadId: string;
    uri: string;
  }) => Promise<PwrSnapMediaRead>;
  resolveRoot: (request: {
    backend: AppServerBackendKind;
    threadId: string;
  }) => string;
  /**
   * The same thread's image directories in the other PwrAgent profiles.
   * Profiles that share a Codex home restore the same threads, and a
   * Markdown-linked image's source is often a temporary file that macOS has
   * since swept away: the first profile to render it may hold the only copy.
   */
  resolveSiblingRoots?: (request: {
    backend: AppServerBackendKind;
    threadId: string;
  }) => Promise<readonly string[]>;
  mkdir: (dirPath: string, options: { recursive: true }) => Promise<unknown>;
  resolveLocalImageLink: (
    sourcePath: string,
    options?: TranscriptImageProtocolOptions,
  ) => Promise<TranscriptImageFileResolution>;
  writeFile: (filePath: string, data: Buffer) => Promise<unknown>;
  /**
   * The pixel size of an image file in this thread's own storage, from its
   * header. Renderers reserve the frame with it before the bytes load.
   */
  readImageDimensions?: ImageDimensionReader;
};

export type TranscriptImageFileResolution =
  | { ok: true; path: string; mimeType: string }
  | { ok: false; status: number; message: string };

/** One read per `pwrsnap://` link per materialization pass. */
type PwrSnapImageMaterializations = Map<
  string,
  Promise<{ url: string } | { unavailableReason: string }>
>;

type MaterializedTranscriptImage = {
  buffer: Buffer;
  extension: string;
  mimeType: string;
  sha256: string;
};

type MaterializedMarkdownLinkedImage = {
  sourceUrl: string;
  url: string;
};

type ApprovedLocalImageRootResolver = {
  (): Promise<readonly string[]>;
  /** The directory a relative Markdown image link resolves against. */
  relativeLinkBase: () => Promise<string | undefined>;
};

function threadImagesSegment(backend: AppServerBackendKind, threadId: string): string {
  return path.join(
    "state",
    "thread-images",
    encodePathSegment(backend),
    encodePathSegment(threadId),
  );
}

let pwrSnapMediaReader: TranscriptImageMaterializerDependencies["readPwrSnapMedia"] | undefined;

/**
 * Where transcripts read PwrSnap media: the MCP gateway, set at startup.
 * Until then every link reads as `session-ended`, since no session exists.
 */
export function setPwrSnapMediaReader(
  reader: TranscriptImageMaterializerDependencies["readPwrSnapMedia"] | undefined,
): void {
  pwrSnapMediaReader = reader;
}

const defaultMaterializerDependencies: TranscriptImageMaterializerDependencies = {
  retainLocalImage: retainLegacyThreadImage,
  readPwrSnapMedia: async (request) =>
    await pwrSnapMediaReader?.(request) ?? { ok: false, reason: "session-ended" },
  resolveRoot: ({ backend, threadId }) =>
    resolveActiveProfilePath(threadImagesSegment(backend, threadId)),
  resolveSiblingRoots: async ({ backend, threadId }) => {
    const profilesDir = path.join(resolvePwragentRoot(), "profiles");
    const activeRoot = resolveActiveProfilePath(threadImagesSegment(backend, threadId));
    let profileNames: string[];
    try {
      profileNames = await readdir(profilesDir);
    } catch {
      return [];
    }
    return profileNames
      .map((name) => path.join(profilesDir, name, threadImagesSegment(backend, threadId)))
      .filter((root) => root !== activeRoot);
  },
  mkdir,
  resolveLocalImageLink: resolveTranscriptImageFile,
  writeFile: writeCachedTranscriptImage,
  readImageDimensions: createCachedImageDimensionReader(),
};

// Shared by history appends, store instances, and renderer materialization.
// A per-append map cannot own concurrent publication of the same destination.
const cachedImagePublications = new Map<string, Promise<void>>();

async function withCachedImagePublication(filePath: string, publish: () => Promise<void>): Promise<void> {
  const absolutePath = path.resolve(filePath);
  const key = process.platform === "win32" ? absolutePath.toLowerCase() : absolutePath;
  const pending = cachedImagePublications.get(key);
  if (pending) return pending;
  const publication = publish();
  cachedImagePublications.set(key, publication);
  try {
    await publication;
  } finally {
    cachedImagePublications.delete(key);
  }
}

/** Publish complete cache files, reusing images retained by an earlier write or read. */
async function writeCachedTranscriptImage(filePath: string, data: Buffer): Promise<void> {
  await withCachedImagePublication(filePath, () => publishCachedTranscriptImage(filePath, data));
}

async function publishStagedTranscriptImage(temporary: string, filePath: string, data?: Buffer): Promise<void> {
  try {
    // Close the staging file before publishing. Windows can deny replacement
    // when another process has just published this destination.
    await rename(temporary, filePath);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (!["EPERM", "EACCES", "EEXIST", "EBUSY"].includes(code ?? "")) throw error;
    // Only an identical, complete winner satisfies this publication. Keep
    // the original error for inaccessible, truncated, or different files.
    const expected = data ?? await readFile(temporary);
    const existing = await readFile(filePath).catch(() => undefined);
    if (!existing?.equals(expected)) throw error;
  }
}

async function publishCachedTranscriptImage(filePath: string, data: Buffer): Promise<void> {
  try {
    if ((await stat(filePath)).size === data.byteLength) return;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }

  const temporary = `${filePath}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporary, data, { mode: 0o600, flag: "wx" });
    await publishStagedTranscriptImage(temporary, filePath, data);
  } finally {
    await rm(temporary, { force: true });
  }
}

/**
 * Retain inline images before appending history. Unlike renderer materialization,
 * a failed write rejects the append so history never references a missing image.
 * Only image fields are visited; text and remote URLs keep their original form.
 */
export async function persistTranscriptEntryImages(
  entries: readonly AppServerThreadEntry[],
  root: string,
): Promise<AppServerThreadEntry[]> {
  const writes = new Map<string, Promise<void>>();
  const retain = async (part: AppServerThreadImagePart): Promise<AppServerThreadImagePart> => {
    const image = parseSupportedImageDataUrl(part.url);
    if (!image) {
      // Forks copy history containing cache URLs. Retain the image in the fork
      // so deleting the source thread cannot remove the fork's image.
      let sourcePath: string | undefined;
      try {
        sourcePath = decodeTranscriptImageProtocolRequest(part.url);
      } catch {
        return part;
      }
      if (!sourcePath || path.dirname(sourcePath) === root) return part;
      const cacheRoot = path.dirname(root);
      if (path.dirname(path.dirname(sourcePath)) !== cacheRoot
        || !/^[a-f0-9]{64}\.[a-z]+$/.test(path.basename(sourcePath))) return part;
      const filePath = path.join(root, path.basename(sourcePath));
      let write = writes.get(filePath);
      if (!write) {
        write = withCachedImagePublication(filePath, async () => {
          await mkdir(root, { recursive: true, mode: 0o700 });
          try {
            await link(sourcePath, filePath);
          } catch (error) {
            const code = (error as NodeJS.ErrnoException).code ?? "";
            if (code === "EEXIST") {
              // This publisher may also own an inline append waiting to repair
              // the same legacy file. Do not reuse a truncated fork target.
              const [source, destination] = await Promise.all([stat(sourcePath), stat(filePath)]);
              if (source.size === destination.size) return;
            } else if (!["EXDEV", "EPERM", "EACCES", "ENOTSUP", "EOPNOTSUPP", "EMLINK"].includes(code)) {
              throw error;
            }
            const temporary = `${filePath}.${randomUUID()}.tmp`;
            try {
              await copyFile(sourcePath, temporary, constants.COPYFILE_EXCL | constants.COPYFILE_FICLONE);
              await publishStagedTranscriptImage(temporary, filePath);
            } finally {
              await rm(temporary, { force: true });
            }
          }
        });
        writes.set(filePath, write);
      }
      await write;
      return { ...part, url: toTranscriptImageProtocolUrl(pathToFileURL(filePath).toString()) };
    }
    const filePath = path.join(root, `${image.sha256}.${image.extension}`);
    let write = writes.get(filePath);
    if (!write) {
      write = (async () => {
        await mkdir(root, { recursive: true, mode: 0o700 });
        await writeCachedTranscriptImage(filePath, image.buffer);
      })();
      writes.set(filePath, write);
    }
    await write;
    return { ...part, url: toTranscriptImageProtocolUrl(pathToFileURL(filePath).toString()) };
  };
  return await Promise.all(entries.map(async (entry) => {
    if (entry.type === "activity") {
      return { ...entry, details: await Promise.all(entry.details.map(async (detail) => ({
        ...detail,
        ...(detail.images ? { images: await Promise.all(detail.images.map(retain)) } : {}),
      }))) };
    }
    if (entry.type === "message" && entry.parts) {
      return { ...entry, parts: await Promise.all(entry.parts.map((part) =>
        part.type === "image" ? retain(part) : part)) };
    }
    return entry;
  }));
}

async function retainLegacyThreadImage(sourcePath: string, owner: ThreadAssetOwner): Promise<string | undefined> {
  if (isThreadAssetPath(sourcePath, owner)) return sourcePath;
  if (!/[\\/]state[\\/](?:image-inputs|turn-input-attachments|thread-assets)[\\/]/u.test(sourcePath)) return undefined;
  const alias = await existingThreadAssetAlias(owner, sourcePath);
  if (alias) return alias;
  const resolved = await resolveTranscriptImageFile(sourcePath);
  if (!resolved.ok) return undefined;
  let bytes: Buffer;
  try {
    ({ bytes } = await readSafeRegularFileBounded(resolved.path, {
      maxBytes: MAX_TRANSCRIPT_IMAGE_BYTES,
      minBytes: 1,
    }));
  } catch {
    return undefined;
  }
  if (!isValidImageContentForMimeType(bytes, resolved.mimeType)) return undefined;
  return await storeThreadAsset(owner, bytes, path.basename(sourcePath), resolved.path);
}

/** One read is one thread, so every missed image shares one profile scan. */
function withMemoizedSiblingRoots(
  deps: TranscriptImageMaterializerDependencies,
): TranscriptImageMaterializerDependencies {
  const retainLocalImage = deps.retainLocalImage;
  if (retainLocalImage) {
    const retained = new Map<string, Promise<string | undefined>>();
    deps = {
      ...deps,
      retainLocalImage: (sourcePath, owner) => {
        const key = `${owner.backend}\0${owner.threadId}\0${sourcePath}`;
        let result = retained.get(key);
        if (!result) {
          result = retainLocalImage(sourcePath, owner).catch(() => undefined);
          retained.set(key, result);
        }
        return result;
      },
    };
  }
  const resolveSiblingRoots = deps.resolveSiblingRoots;
  if (!resolveSiblingRoots) {
    return deps;
  }
  const roots = new Map<string, Promise<readonly string[]>>();
  return {
    ...deps,
    resolveSiblingRoots: (request) => {
      const key = `${request.backend}\0${request.threadId}`;
      let resolved = roots.get(key);
      if (!resolved) {
        resolved = resolveSiblingRoots(request).catch(() => []);
        roots.set(key, resolved);
      }
      return resolved;
    },
  };
}

function createApprovedLocalImageRootResolver(
  options: TranscriptImageMaterializationOptions,
): ApprovedLocalImageRootResolver {
  let roots: Promise<readonly string[]> | undefined;
  let relativeLinkBase: Promise<string | undefined> | undefined;
  const resolver = async () => {
    if (!roots) {
      roots = (async () => {
        const configuredRoots = options.approvedLocalImageRoots
          ?? await options.resolveApprovedLocalImageRoots?.().catch(() => [])
          ?? [];
        if (!options.includeTemporaryImageRoots) {
          return configuredRoots;
        }

        const temporaryRoots = [os.tmpdir()];
        // macOS agent/browser tools frequently return explicit `/tmp/...`
        // paths even though Node's TMPDIR points at `/var/folders/...`.
        if (path.sep === "/") {
          temporaryRoots.push("/tmp");
        }
        return [...new Set([...configuredRoots, ...temporaryRoots])];
      })();
    }
    return await roots;
  };
  return Object.assign(resolver, {
    relativeLinkBase: async () => {
      relativeLinkBase ??= (async () => {
        const base = await options.resolveRelativeImageLinkBase?.().catch(() => undefined);
        return base && path.isAbsolute(base) ? base : undefined;
      })();
      return await relativeLinkBase;
    },
  });
}

export function toTranscriptImageProtocolUrl(src: string): string {
  return `pwragent-image://file/${encodeURIComponent(src)}`;
}

export function toFederatedTranscriptImageProtocolUrl(
  instanceId: FederationInstanceId,
  src: string,
): string {
  return `pwragent-image://federation/${encodeURIComponent(instanceId)}/${encodeURIComponent(src)}`;
}

export function rewriteTranscriptImageUrlsForRenderer(
  response: AppServerReadThreadResponse,
): AppServerReadThreadResponse {
  return rewriteTranscriptImageUrls(response, (url) =>
    isFileImageUrl(url) ? toTranscriptImageProtocolUrl(url) : undefined,
  );
}

/** Only owner-local files need routing through the owning peer. */
export function rewriteFederatedTranscriptImageUrlForRenderer(
  url: string,
  instanceId: FederationInstanceId,
): string {
  return isLocalTranscriptImageUrl(url)
    ? toFederatedTranscriptImageProtocolUrl(instanceId, url)
    : url;
}

/**
 * Validates and scopes a peer-supplied image URL to `sourceInstanceId`.
 * Owner-local `pwragent-image://file/...` URLs are rewritten to
 * `pwragent-image://federation/<sourceInstanceId>/...`; cross-peer
 * federation URLs, malformed/obfuscated protocol URLs, and `file:` URLs
 * return `undefined` so every federated ingress path drops them uniformly.
 */
export function sanitizeFederatedTranscriptImageUrlForRenderer(
  url: unknown,
  sourceInstanceId: FederationInstanceId,
): string | undefined {
  if (typeof url !== "string" || !url.trim()) {
    return undefined;
  }
  const parsed = parseTranscriptImageUrl(url);
  switch (parsed.kind) {
    case "local-file":
      return toFederatedTranscriptImageProtocolUrl(sourceInstanceId, url);
    case "federated":
      return parsed.ownerImage && parsed.instanceId === sourceInstanceId
        ? url
        : undefined;
    case "malformed-protocol":
    case "file":
    case "blob":
      return undefined;
    case "inline-data":
      return DATA_IMAGE_EXTENSIONS.has(parsed.mimeType) ? url : undefined;
    case "remote-http":
      return url;
    case "other":
      return isPwrSnapResourceUri(url) ? url : undefined;
    default:
      return assertNever(parsed, "sanitizeFederatedTranscriptImageUrlForRenderer");
  }
}

/**
 * Sanitizes peer-supplied queued turn `input` items (`readQueuedTurn`), scoping
 * `type: "image"` URLs to `sourceInstanceId` and dropping unsafe/cross-peer/
 * obfuscated/non-string image URLs (and `localImage` paths disguised as protocol
 * or `file:` URLs).
 */
export function sanitizeFederatedTurnInputItems(
  input: readonly AppServerTurnInputItem[],
  sourceInstanceId: FederationInstanceId,
): AppServerTurnInputItem[] {
  const sanitized: AppServerTurnInputItem[] = [];
  for (const item of input) {
    if (!item || typeof item !== "object") {
      continue;
    }
    if (item.type === "image") {
      const safeUrl = sanitizeFederatedTranscriptImageUrlForRenderer(item.url, sourceInstanceId);
      if (!safeUrl) {
        continue;
      }
      sanitized.push(safeUrl === item.url ? item : { ...item, url: safeUrl });
      continue;
    }
    if (item.type === "localImage") {
      if (typeof item.path !== "string" || !item.path.trim()) {
        continue;
      }
      const parsedPath = parseTranscriptImageUrl(item.path);
      if (
        parsedPath.kind === "local-file"
        || parsedPath.kind === "federated"
        || parsedPath.kind === "malformed-protocol"
        || parsedPath.kind === "file"
      ) {
        continue;
      }
    }
    sanitized.push(item);
  }
  return sanitized;
}

export type AppServerThreadImagePartSanitizePolicy =
  | "literal_image"
  | "federated_image_url"
  | "non_empty_string"
  | "positive_finite_number";

/**
 * Exhaustive ingress sanitization policy for every `AppServerThreadImagePart`
 * field. Adding a new field to `AppServerThreadImagePart` fails typecheck
 * until its federated sanitization rule is declared here.
 */
export const APP_SERVER_THREAD_IMAGE_PART_SANITIZE_POLICY = {
  type: "literal_image",
  url: "federated_image_url",
  alt: "non_empty_string",
  sourceUrl: "non_empty_string",
  unavailableReason: "non_empty_string",
  width: "positive_finite_number",
  height: "positive_finite_number",
} as const satisfies Record<
  keyof AppServerThreadImagePart,
  AppServerThreadImagePartSanitizePolicy
>;

const IMAGE_PART_SANITIZE_ENTRIES = Object.entries(
  APP_SERVER_THREAD_IMAGE_PART_SANITIZE_POLICY,
) as Array<[keyof AppServerThreadImagePart, AppServerThreadImagePartSanitizePolicy]>;

function sanitizeFederatedImagePart(
  candidate: unknown,
  sourceInstanceId: FederationInstanceId,
): AppServerThreadImagePart | undefined {
  if (!candidate || typeof candidate !== "object" || Array.isArray(candidate)) {
    return undefined;
  }
  const part = candidate as Record<string, unknown>;
  const result: Record<string, unknown> = {};
  for (const [key, policy] of IMAGE_PART_SANITIZE_ENTRIES) {
    const rawValue = Object.hasOwn(part, key) ? part[key] : undefined;
    switch (policy) {
      case "literal_image":
        if (rawValue !== "image") {
          return undefined;
        }
        result[key] = "image";
        break;
      case "federated_image_url": {
        if (typeof rawValue !== "string") {
          return undefined;
        }
        const safeUrl = sanitizeFederatedTranscriptImageUrlForRenderer(
          rawValue,
          sourceInstanceId,
        );
        if (!safeUrl) {
          return undefined;
        }
        result[key] = safeUrl;
        break;
      }
      case "non_empty_string":
        if (typeof rawValue === "string" && rawValue) {
          result[key] = rawValue;
        }
        break;
      case "positive_finite_number":
        if (typeof rawValue === "number" && Number.isFinite(rawValue) && rawValue > 0) {
          result[key] = rawValue;
        }
        break;
      default:
        assertNever(policy, "sanitizeFederatedImagePart");
    }
  }
  return result as AppServerThreadImagePart;
}

/**
 * Validates peer-supplied `rendererImageParts` and scopes every protocol image
 * URL to `sourceInstanceId`. Unrewritten owner-local URLs are scoped to the
 * sending peer; cross-peer, raw `file://`, unknown protocol hosts, and
 * malformed entries are dropped. Preserves an explicit `[]` so blocked local
 * image items keep suppressing raw fallback URLs.
 */
export function sanitizeFederatedRendererImageParts(
  value: unknown,
  sourceInstanceId: FederationInstanceId,
): AppServerThreadImagePart[] | undefined {
  if (!Array.isArray(value)) {
    return undefined;
  }
  const sanitized: AppServerThreadImagePart[] = [];
  for (const candidate of value) {
    const part = sanitizeFederatedImagePart(candidate, sourceInstanceId);
    if (part) {
      sanitized.push(part);
    }
  }
  const droppedCount = value.length - sanitized.length;
  if (droppedCount > 0) {
    mainBoundaryTripwire.record({
      kind: "federated-image-parts-dropped",
      surface: "main",
      reason: "sanitized-entries-dropped",
      count: droppedCount,
    });
  }
  return sanitized;
}

const FEDERATED_NOTIFICATION_IMAGE_CONTENT_TYPES = new Set([
  "image",
  "inputimage",
  "imageurl",
]);

function sanitizeFederatedImageContentArray(
  entries: readonly unknown[],
  sourceInstanceId: FederationInstanceId,
): { changed: boolean; items: unknown[] } {
  let changed = false;
  const sanitized: unknown[] = [];
  for (const part of entries) {
    if (!part || typeof part !== "object" || Array.isArray(part)) {
      sanitized.push(part);
      continue;
    }
    const record = part as Record<string, unknown>;
    const normalizedType = typeof record.type === "string"
      ? record.type.replace(/[-_\s]/g, "").toLowerCase()
      : undefined;
    if (!normalizedType || !FEDERATED_NOTIFICATION_IMAGE_CONTENT_TYPES.has(normalizedType)) {
      sanitized.push(part);
      continue;
    }
    const hasUrl = typeof record.url === "string";
    const hasSnakeImageUrl = typeof record.image_url === "string";
    const hasCamelImageUrl = typeof record.imageUrl === "string";
    if (!hasUrl && !hasSnakeImageUrl && !hasCamelImageUrl) {
      sanitized.push(part);
      continue;
    }
    const nextUrl = hasUrl
      ? sanitizeFederatedTranscriptImageUrlForRenderer(record.url as string, sourceInstanceId)
      : undefined;
    const nextSnakeImageUrl = hasSnakeImageUrl
      ? sanitizeFederatedTranscriptImageUrlForRenderer(record.image_url as string, sourceInstanceId)
      : undefined;
    const nextCamelImageUrl = hasCamelImageUrl
      ? sanitizeFederatedTranscriptImageUrlForRenderer(record.imageUrl as string, sourceInstanceId)
      : undefined;
    if (
      (hasUrl && !nextUrl)
      || (hasSnakeImageUrl && !nextSnakeImageUrl)
      || (hasCamelImageUrl && !nextCamelImageUrl)
    ) {
      changed = true;
      continue;
    }
    if (
      (hasUrl && nextUrl !== record.url)
      || (hasSnakeImageUrl && nextSnakeImageUrl !== record.image_url)
      || (hasCamelImageUrl && nextCamelImageUrl !== record.imageUrl)
    ) {
      changed = true;
      sanitized.push({
        ...record,
        ...(hasUrl ? { url: nextUrl } : {}),
        ...(hasSnakeImageUrl ? { image_url: nextSnakeImageUrl } : {}),
        ...(hasCamelImageUrl ? { imageUrl: nextCamelImageUrl } : {}),
      });
    } else {
      sanitized.push(part);
    }
  }
  return { changed, items: sanitized };
}

/**
 * Sanitizes peer-supplied image URLs embedded inside live `item/started` and
 * `item/completed` notification payloads (`item.content`, `item.contentItems`,
 * `item.content_items`, and `item.images`), enforcing the same `sourceInstanceId`
 * scoping and unsafe-scheme rejection as `rendererImageParts` and hydrated
 * `readThread` replays.
 */
export function sanitizeFederatedNotificationImageContent(
  notification: AgentEvent["notification"],
  sourceInstanceId: FederationInstanceId,
): AgentEvent["notification"] {
  if (
    notification.method !== "item/started"
    && notification.method !== "item/completed"
  ) {
    return notification;
  }
  const params = notification.params as Record<string, unknown> | null | undefined;
  if (!params || typeof params !== "object") {
    return notification;
  }
  const itemValue = params.item;
  if (!itemValue || typeof itemValue !== "object" || Array.isArray(itemValue)) {
    return notification;
  }
  const item = itemValue as Record<string, unknown>;
  let itemChanged = false;
  let nextContent: unknown[] | undefined;
  if (Array.isArray(item.content)) {
    const result = sanitizeFederatedImageContentArray(item.content, sourceInstanceId);
    if (result.changed) {
      nextContent = result.items;
      itemChanged = true;
    }
  }
  let nextContentItems: unknown[] | undefined;
  if (Array.isArray(item.contentItems)) {
    const result = sanitizeFederatedImageContentArray(item.contentItems, sourceInstanceId);
    if (result.changed) {
      nextContentItems = result.items;
      itemChanged = true;
    }
  }
  let nextSnakeContentItems: unknown[] | undefined;
  if (Array.isArray(item.content_items)) {
    const result = sanitizeFederatedImageContentArray(item.content_items, sourceInstanceId);
    if (result.changed) {
      nextSnakeContentItems = result.items;
      itemChanged = true;
    }
  }
  let nextImages: AppServerThreadImagePart[] | undefined;
  if (Array.isArray(item.images)) {
    const sanitizedImages = sanitizeFederatedRendererImageParts(item.images, sourceInstanceId) ?? [];
    if (item.images.length > 0 || sanitizedImages.length > 0) {
      nextImages = sanitizedImages;
      itemChanged = true;
    }
  }
  if (!itemChanged) {
    return notification;
  }
  return {
    ...notification,
    params: {
      ...params,
      item: {
        ...item,
        ...(nextContent !== undefined ? { content: nextContent } : {}),
        ...(nextContentItems !== undefined ? { contentItems: nextContentItems } : {}),
        ...(nextSnakeContentItems !== undefined ? { content_items: nextSnakeContentItems } : {}),
        ...(nextImages !== undefined ? { images: nextImages } : {}),
      },
    },
  } as AgentEvent["notification"];
}

function classifyFederatedImagePartUrl(
  url: string,
): "protocol-url" | "embedded-image" | undefined {
  const parsed = parseTranscriptImageUrl(url);
  switch (parsed.kind) {
    case "local-file":
    case "federated":
    case "malformed-protocol":
      return "protocol-url";
    case "inline-data":
    case "remote-http":
      return "embedded-image";
    case "file":
    case "blob":
    case "other":
      return undefined;
    default:
      return assertNever(parsed, "classifyFederatedImagePartUrl");
  }
}

function normalizeFederatedToolImageUrl(value: string): string | undefined {
  return normalizeSafeToolImageUrl(value, {
    allowFile: true,
    allowProtocol: "all",
    allowPwrSnap: true,
  });
}

function markdownContainsTranscriptImageProtocolDestination(text: string): boolean {
  // Fast bailout: prose without the protocol scheme or CommonMark link/image
  // syntax never needs Markdown AST parsing.
  if (!text.toLowerCase().includes(`${TRANSCRIPT_IMAGE_PROTOCOL_SCHEME}:`)) {
    return false;
  }
  if (!text.includes("](") && !text.includes("]:") && !text.includes("<")) {
    return false;
  }
  const tree = fromMarkdown(text) as unknown as MdastLikeNode;
  const definitions = new Map<string, string>();
  const collectDefinitions = (node: MdastLikeNode): void => {
    if (node.type === "definition" && typeof node.identifier === "string" && typeof node.url === "string") {
      const key = node.identifier.toLowerCase();
      if (!definitions.has(key)) {
        definitions.set(key, node.url);
      }
    }
    if (Array.isArray(node.children)) {
      for (const child of node.children) {
        collectDefinitions(child);
      }
    }
  };
  collectDefinitions(tree);

  let found = false;
  const walk = (node: MdastLikeNode): void => {
    if (found) return;
    if (node.type === "image" || node.type === "link") {
      const destination = typeof node.url === "string" ? node.url : "";
      if (destination && classifyFederatedImagePartUrl(destination) === "protocol-url") {
        found = true;
        return;
      }
    } else if (node.type === "imageReference" || node.type === "linkReference") {
      const destination = typeof node.identifier === "string"
        ? definitions.get(node.identifier.toLowerCase())
        : undefined;
      if (destination && classifyFederatedImagePartUrl(destination) === "protocol-url") {
        found = true;
        return;
      }
    }
    if (Array.isArray(node.children)) {
      for (const child of node.children) {
        walk(child);
        if (found) return;
      }
    }
  };
  walk(tree);
  return found;
}

/**
 * Flags incoming federated `item/completed` events whose payload carries
 * owner-materializable images (`imageView`, `imageGeneration`, `pwragent-image://`
 * protocol references, or embedded renderable image parts) yet arrived with
 * `rendererImageParts === undefined`.
 *
 * Explicit `rendererImageParts: []` (e.g. blocked local image views) and plain
 * markdown text referencing unmaterialized local paths or mentioning the
 * protocol scheme in prose/code stay silent.
 */
export function observeFederatedCompletedItemRendererImageParts(
  event: AgentEvent,
  registry: BoundaryTripwireRegistry = mainBoundaryTripwire,
): void {
  if (
    event.federationTarget?.scope !== "remote"
    || event.notification.method !== "item/completed"
    || event.rendererImageParts !== undefined
  ) {
    return;
  }
  const item = event.notification.params.item;
  if (!item || typeof item !== "object" || Array.isArray(item)) {
    return;
  }
  const record = item as Record<string, unknown>;
  if (typeof record.id !== "string") {
    return;
  }

  let detailCode: "image-view" | "image-generation" | "protocol-url" | "embedded-image" | undefined;
  if (event.backend === "codex" && record.type === "imageView") {
    detailCode = "image-view";
  } else if (event.backend === "codex" && record.type === "imageGeneration") {
    detailCode = "image-generation";
  } else {
    const isMessage = record.type === "agentMessage"
      && (typeof record.text === "string" || Array.isArray(record.content));
    if (
      isMessage
      && typeof record.text === "string"
      && markdownContainsTranscriptImageProtocolDestination(record.text)
    ) {
      detailCode = "protocol-url";
    }
    if (!detailCode) {
      const candidateParts = [
        ...(isMessage ? readCompletedItemImageParts(record.content) : []),
        ...codexToolResultImageParts(record, {
          normalizeDynamicImageUrl: normalizeFederatedToolImageUrl,
        }),
        ...(isMessage ? [] : readCompletedItemImageParts(record.images, normalizeFederatedToolImageUrl)),
      ];
      for (const part of candidateParts) {
        const classified = classifyFederatedImagePartUrl(part.url);
        if (classified === "protocol-url") {
          detailCode = "protocol-url";
          break;
        }
        if (classified === "embedded-image") {
          detailCode = "embedded-image";
        }
      }
    }
  }

  if (detailCode) {
    registry.record({
      kind: "federated-image-parts-dropped",
      surface: "main",
      reason: "missing-renderer-image-parts",
      detailCode,
    });
  }
}

/** Bytes are the real bound; the entry count only caps bookkeeping. */
const DEFAULT_FEDERATED_IMAGE_CACHE_MAX_ENTRIES = 1024;
const DEFAULT_FEDERATED_IMAGE_CACHE_MAX_BYTES = 32 * 1024 * 1024;

/**
 * Coalesces concurrent Federation image RPCs and retains a bounded byte/entry
 * LRU of validated immutable image payloads so protocol `<img>` loads,
 * immediate alpha probes, and Copy Image share a single transfer.
 *
 * A preview and its original are separate entries. An owner may answer a
 * preview request with the original (a small image, or an owner that predates
 * previews); that answer is kept as the original, so it is never sent twice,
 * even to a request for the original that overlaps it.
 */
export function createCachedFederatedImageResolver(
  resolveFederatedImage: NonNullable<TranscriptImageProtocolInstallOptions["resolveFederatedImage"]>,
  options: { maxEntries?: number; maxBytes?: number } = {},
): NonNullable<TranscriptImageProtocolInstallOptions["resolveFederatedImage"]> {
  const maxEntries = Math.max(1, options.maxEntries ?? DEFAULT_FEDERATED_IMAGE_CACHE_MAX_ENTRIES);
  const maxBytes = Math.max(1, options.maxBytes ?? DEFAULT_FEDERATED_IMAGE_CACHE_MAX_BYTES);
  type Transfer = { response: FederatedTranscriptImageResponse; isOriginal: boolean };
  const cache = new Map<string, { response: FederatedTranscriptImageResponse; bytes: number }>();
  const inFlight = new Map<string, Promise<Transfer>>();
  let totalBytes = 0;

  const store = (key: string, response: FederatedTranscriptImageResponse, bytes: number): void => {
    const previous = cache.get(key);
    if (previous) {
      totalBytes -= previous.bytes;
      cache.delete(key);
    }
    while (cache.size >= maxEntries || totalBytes + bytes > maxBytes) {
      const oldestKey = cache.keys().next().value;
      if (oldestKey === undefined) break;
      const oldest = cache.get(oldestKey);
      cache.delete(oldestKey);
      if (oldest) totalBytes -= oldest.bytes;
    }
    cache.set(key, { response, bytes });
    totalBytes += bytes;
  };

  return async (request) => {
    const originalKey = `${request.instanceId}\u0000${request.url}`;
    const previewKey = `${originalKey}\u0000preview`;
    // The original also satisfies a preview request; never the reverse.
    const usableKeys = request.preview ? [previewKey, originalKey] : [originalKey];
    for (const key of usableKeys) {
      const hit = cache.get(key);
      if (hit) {
        cache.delete(key);
        cache.set(key, hit);
        return hit.response;
      }
    }
    for (const key of usableKeys) {
      const existing = inFlight.get(key);
      if (existing) return (await existing).response;
    }

    const transfer = async (): Promise<Transfer> => {
      const response = await resolveFederatedImage(request);
      const decoded = decodeFederatedTranscriptImageResponse(response);
      if (!decoded) return { response, isOriginal: false };
      const isOriginal = !(request.preview && response.preview === true);
      const canonical: FederatedTranscriptImageResponse = {
        dataBase64: decoded.bytes.toString("base64"),
        mimeType: decoded.mimeType,
      };
      if (decoded.bytes.byteLength <= maxBytes) {
        store(isOriginal ? originalKey : previewKey, canonical, decoded.bytes.byteLength);
      }
      return { response: canonical, isOriginal };
    };
    // A preview already on its way may turn out to be the original. It is
    // small when it is not, so waiting costs less than sending both.
    const pendingPreview = request.preview ? undefined : inFlight.get(previewKey);
    const pending = pendingPreview
      ? pendingPreview.then((preview) => preview.isOriginal ? preview : transfer(), transfer)
      : transfer();
    const requestKey = request.preview ? previewKey : originalKey;
    inFlight.set(requestKey, pending);
    try {
      return (await pending).response;
    } finally {
      if (inFlight.get(requestKey) === pending) {
        inFlight.delete(requestKey);
      }
    }
  };
}

export function rewriteFederatedTranscriptImageUrlsForRenderer(
  response: AppServerReadThreadResponse,
  instanceId: FederationInstanceId,
): AppServerReadThreadResponse {
  const sanitizeMessage = <T extends AppServerThreadMessage>(message: T): T => {
    if (!message.parts?.some((part) => part?.type === "image")) {
      return message;
    }
    const parts: AppServerThreadMessagePart[] = [];
    for (const part of message.parts) {
      if (!part || part.type !== "image") {
        if (part) {
          parts.push(part);
        }
        continue;
      }
      const sanitizedPart = sanitizeFederatedImagePart(part, instanceId);
      if (sanitizedPart) {
        parts.push(sanitizedPart);
      }
    }
    return { ...message, parts };
  };

  return {
    ...response,
    replay: {
      ...response.replay,
      entries: response.replay.entries.map((entry) => {
        if (entry.type === "activity") {
          let entryChanged = false;
          const details = entry.details.map((detail) => {
            if (!detail.images?.length) {
              return detail;
            }
            const images: AppServerThreadImagePart[] = [];
            for (const image of detail.images) {
              const sanitizedPart = sanitizeFederatedImagePart(image, instanceId);
              if (sanitizedPart) {
                images.push(sanitizedPart);
              }
            }
            entryChanged = true;
            return { ...detail, images };
          });
          return entryChanged ? { ...entry, details } : entry;
        }
        if (entry.type !== "message") {
          return entry;
        }
        return sanitizeMessage(entry);
      }),
      messages: response.replay.messages.map((message) => sanitizeMessage(message)),
    },
  };
}

export async function materializeTranscriptImageUrlsForRenderer(
  response: AppServerReadThreadResponse,
  dependencies: Partial<TranscriptImageMaterializerDependencies> = {},
  options: TranscriptImageMaterializationOptions = {},
): Promise<AppServerReadThreadResponse> {
  const mergedDeps = { ...defaultMaterializerDependencies, ...dependencies };
  const rootCache = createTranscriptImageRootCache();
  const deps = withMemoizedSiblingRoots(
    mergedDeps.resolveLocalImageLink === resolveTranscriptImageFile
      ? {
          ...mergedDeps,
          resolveLocalImageLink: (sourcePath, resolveOptions) =>
            resolveTranscriptImageFile(sourcePath, resolveOptions, rootCache),
        }
      : mergedDeps,
  );
  const resolveApprovedLocalImageRoots = createApprovedLocalImageRootResolver(options);
  const materializedFileWrites = new Map<string, Promise<void>>();
  const pwrSnapImages: PwrSnapImageMaterializations = new Map();
  const markdownLinkImageResolutions = new Map<
    string,
    Promise<TranscriptImageFileResolution>
  >();
  const materializedMarkdownLinkedImages = new Map<
    string,
    Promise<MaterializedMarkdownLinkedImage | undefined>
  >();

  const materialized: AppServerReadThreadResponse = {
    ...response,
    replay: {
      ...response.replay,
      entries: await Promise.all(
        response.replay.entries.map((entry) =>
          materializeTranscriptEntryImageUrls(
            entry,
            response,
            deps,
            materializedFileWrites,
            pwrSnapImages,
            markdownLinkImageResolutions,
            materializedMarkdownLinkedImages,
            resolveApprovedLocalImageRoots,
          ),
        ),
      ),
      messages: await Promise.all(
        response.replay.messages.map((message) =>
          materializeTranscriptMessageImageUrls(
            message,
            response,
            deps,
            materializedFileWrites,
            pwrSnapImages,
            markdownLinkImageResolutions,
            materializedMarkdownLinkedImages,
            resolveApprovedLocalImageRoots,
          ),
        ),
      ),
    },
  };
  return await withOwnedImageDimensions(materialized, deps);
}

/**
 * Adds each owned image's pixel size, so a renderer can reserve its frame
 * before the bytes arrive. Only files in this thread's own image storage are
 * read: the cache copies every materialized image there, and nothing outside
 * it is opened.
 */
async function withOwnedImageDimensions(
  response: AppServerReadThreadResponse,
  deps: TranscriptImageMaterializerDependencies,
): Promise<AppServerReadThreadResponse> {
  const readDimensions = deps.readImageDimensions;
  if (!readDimensions) return response;
  const owner = { backend: response.backend, threadId: response.threadId };
  const imageRoot = deps.resolveRoot(owner);
  // A reply appears in both `entries` and `messages`: one read per URL.
  const dimensionsByUrl = new Map<string, Promise<ImageDimensions | undefined>>();
  const dimensionsFor = (url: string): Promise<ImageDimensions | undefined> => {
    let pending = dimensionsByUrl.get(url);
    if (!pending) {
      let filePath: string | undefined;
      try {
        filePath = decodeTranscriptImageProtocolRequest(url);
      } catch {
        filePath = undefined;
      }
      pending = filePath && (isPathInsideRoot(filePath, imageRoot) || isThreadAssetPath(filePath, owner))
        ? readDimensions(filePath).catch(() => undefined)
        : Promise.resolve(undefined);
      dimensionsByUrl.set(url, pending);
    }
    return pending;
  };
  const sized = async (image: AppServerThreadImagePart): Promise<AppServerThreadImagePart> => {
    if (image.width !== undefined || image.unavailableReason) return image;
    const dimensions = await dimensionsFor(image.url);
    return dimensions ? { ...image, width: dimensions.width, height: dimensions.height } : image;
  };
  const sizedParts = async <T extends AppServerThreadMessage>(message: T): Promise<T> =>
    message.parts?.some((part) => part.type === "image")
      ? {
          ...message,
          parts: await Promise.all(message.parts.map((part) => part.type === "image" ? sized(part) : part)),
        }
      : message;
  return {
    ...response,
    replay: {
      ...response.replay,
      entries: await Promise.all(response.replay.entries.map(async (entry) => {
        if (entry.type === "message") return await sizedParts(entry);
        if (entry.type !== "activity" || !entry.details.some((detail) => detail.images?.length)) return entry;
        return {
          ...entry,
          details: await Promise.all(entry.details.map(async (detail) => detail.images?.length
            ? { ...detail, images: await Promise.all(detail.images.map(sized)) }
            : detail)),
        };
      })),
      messages: await Promise.all(response.replay.messages.map(sizedParts)),
    },
  };
}

/** True when a live event may carry images that must be retained for renderers. */
export function shouldMaterializeLiveTranscriptImageEvent(event: AgentEvent): boolean {
  if (event.notification.method !== "item/completed") return false;
  const item = event.notification.params.item;
  if (!item || typeof item !== "object" || Array.isArray(item)) return false;
  const record = item as Record<string, unknown>;
  const normalizedType = typeof record.type === "string"
    ? record.type.replace(/[-_\s]/g, "").toLowerCase()
    : undefined;
  return normalizedType === "agentmessage"
    || normalizedType === "imageview"
    || normalizedType === "imagegeneration"
    || normalizedType === "mcptoolcall"
    || normalizedType === "dynamictoolcall"
    || (normalizedType === "commandexecution" && Array.isArray(record.images) && record.images.length > 0);
}

/** Live items use the same cache identities and trust checks as history reads. */
export async function materializeTranscriptImageEventForRenderer(
  event: AgentEvent,
  dependencies: Partial<TranscriptImageMaterializerDependencies> = {},
  options: TranscriptImageMaterializationOptions = {},
): Promise<AgentEvent> {
  if (event.notification.method !== "item/completed") return event;
  const { item, threadId } = event.notification.params;
  if (!item || typeof item !== "object") return event;
  const record = item as Record<string, unknown>;
  if (typeof record.id !== "string") return event;
  const isMessage = record.type === "agentMessage"
    && (typeof record.text === "string" || Array.isArray(record.content));
  const isImageView = event.backend === "codex" && record.type === "imageView";
  const isImageGeneration = event.backend === "codex" && record.type === "imageGeneration";
  const messageContentImages = isMessage ? readCompletedItemImageParts(record.content) : [];
  const imageGenerationImages = isImageGeneration
    ? buildCodexImageGenerationDetail(record, {
        notificationMethod: "item/completed",
        toFileUrl: (filePath) => pathToFileURL(filePath).toString(),
      }).images ?? []
    : [];
  const normalizeOwnerImageUrl = (value: string) =>
    normalizeRenderableDynamicToolImageUrl(value, process.platform === "win32");
  const toolImages = [
    ...codexToolResultImageParts(record, {
      normalizeDynamicImageUrl: normalizeOwnerImageUrl,
    }),
    ...imageGenerationImages,
    ...(isMessage ? [] : readCompletedItemImageParts(record.images, normalizeOwnerImageUrl)),
  ];
  const dedupedToolImages = dedupeImagePartsByUrl(toolImages);
  if (!isMessage && !isImageView && !isImageGeneration && dedupedToolImages.length === 0) return event;
  const sourcePath = isImageView && typeof record.path === "string" && path.isAbsolute(record.path)
    ? record.path : undefined;
  const sourceUrl = sourcePath ? pathToFileURL(sourcePath).toString() : undefined;
  const messageText = isMessage && typeof record.text === "string" ? record.text : "";
  const message: AppServerThreadMessage = {
    id: record.id,
    role: "assistant",
    text: messageText,
    ...(messageContentImages.length > 0
      ? {
          parts: [
            ...(messageText ? [{ type: "text" as const, text: messageText }] : []),
            ...messageContentImages,
          ],
        }
      : {}),
  };
  const result = await materializeTranscriptImageUrlsForRenderer({
    backend: event.backend,
    threadId,
    fetchedAt: 0,
    replay: {
      messages: isMessage ? [message] : [],
      entries: dedupedToolImages.length || (sourceUrl && sourcePath) ? [{
        type: "activity", id: record.id, summary: "Tool images", status: "completed",
        details: [{
          id: record.id, kind: "command", label: "Tool images", status: "completed",
          images: dedupedToolImages.length ? dedupedToolImages
            : [{ type: "image", url: sourceUrl!, sourceUrl, alt: path.basename(sourcePath!) }],
        }],
      }] : [],
      pagination: { supportsPagination: false, hasPreviousPage: false },
    },
  }, dependencies, options);
  const activity = result.replay.entries[0];
  const images = isImageView || isImageGeneration || dedupedToolImages.length
    ? activity?.type === "activity" ? activity.details[0]?.images ?? [] : []
    : result.replay.messages[0]?.parts?.filter(
        (part): part is AppServerThreadImagePart => part.type === "image",
      ) ?? [];
  return images.length || isImageView || isImageGeneration
    ? { ...event, rendererImageParts: images }
    : event;
}

/**
 * Resolve the images belonging to one assistant message into provider-safe
 * image parts. Local files, data images, and live PwrSnap resource links are
 * first copied into the durable transcript cache, then returned as data URLs
 * so messaging adapters never receive renderer-only `pwragent-image://` URLs.
 * Ordinary remote URLs remain remote URLs for adapters that can embed them.
 */
export async function materializeTranscriptMessageImagesForMessaging(
  owner: Pick<AppServerReadThreadResponse, "backend" | "threadId">,
  message: AppServerThreadMessage,
  dependencies: Partial<TranscriptImageMaterializerDependencies> = {},
  options: TranscriptImageMaterializationOptions = {},
): Promise<AppServerThreadImagePart[]> {
  const scopedMessage = message.parts?.some((part) => part.type === "text")
    ? message
    : {
        ...message,
        parts: [
          { type: "text" as const, text: message.text },
          ...(message.parts ?? []),
        ],
      };
  const scopedResponse: AppServerReadThreadResponse = {
    backend: owner.backend,
    fetchedAt: 0,
    threadId: owner.threadId,
    replay: {
      entries: [],
      messages: [scopedMessage],
      pagination: { supportsPagination: false, hasPreviousPage: false },
    },
  };
  // One resolver for both passes, consulted only for a file that the default
  // roots do not cover. Looking up a thread's approved roots parses its
  // overlay, which a reply with no local image never needs.
  const resolveApprovedLocalImageRoots = createApprovedLocalImageRootResolver(options);
  const materialized = await materializeTranscriptImageUrlsForRenderer(
    scopedResponse,
    dependencies,
    {
      resolveApprovedLocalImageRoots,
      resolveRelativeImageLinkBase: resolveApprovedLocalImageRoots.relativeLinkBase,
    },
  );
  const materializedMessage = materialized.replay.messages[0];
  if (!materializedMessage) {
    return [];
  }

  return await resolveMessageImagePartsForMessaging(
    materializedMessage,
    async (url) => await transcriptImageUrlForMessaging(
      url,
      resolveApprovedLocalImageRoots,
    ),
  );
}

/**
 * Map a message's image parts to provider-safe URLs, dropping any the
 * resolver cannot serve. Parts resolve concurrently and keep message order.
 */
async function resolveMessageImagePartsForMessaging(
  message: AppServerThreadMessage,
  resolveUrl: (url: string) => Promise<string | undefined>,
): Promise<AppServerThreadImagePart[]> {
  const imageParts = message.parts?.filter(
    (part): part is AppServerThreadImagePart => part.type === "image",
  ) ?? [];
  const resolved = await Promise.all(
    imageParts.map(async (part) => {
      const providerUrl = await resolveUrl(part.url);
      return providerUrl ? { ...part, url: providerUrl } : undefined;
    }),
  );
  return resolved.filter(
    (part): part is AppServerThreadImagePart => part !== undefined,
  );
}

async function transcriptImageUrlForMessaging(
  url: string,
  resolveApprovedLocalImageRoots: ApprovedLocalImageRootResolver,
): Promise<string | undefined> {
  const parsed = parseTranscriptImageUrl(url);
  let sourcePath: string | undefined;
  switch (parsed.kind) {
    case "inline-data":
      return parsed.mimeType.startsWith("image/") ? url : undefined;
    case "remote-http":
      return parsed.protocol === "https:" ? url : undefined;
    case "local-file":
      sourcePath = decodeTranscriptImageProtocolRequest(url);
      break;
    case "federated":
    case "malformed-protocol":
    case "blob":
    case "other":
      return undefined;
    case "file":
      sourcePath = isFileImageUrl(url) ? localImageLinkPath(url) : undefined;
      break;
    default:
      return assertNever(parsed, "transcriptImageUrlForMessaging");
  }
  if (!sourcePath) {
    return undefined;
  }

  let resolution = await resolveTranscriptImageFile(sourcePath);
  if (!resolution.ok && resolution.status === 403) {
    resolution = await resolveTranscriptImageFile(sourcePath, {
      additionalAllowedRoots: await resolveApprovedLocalImageRoots(),
    });
  }
  if (!resolution.ok) {
    return undefined;
  }
  let buffer: Buffer;
  try {
    ({ bytes: buffer } = await readSafeRegularFileBounded(resolution.path, {
      maxBytes: MAX_TRANSCRIPT_IMAGE_BYTES,
      minBytes: 1,
    }));
  } catch {
    return undefined;
  }
  if (!isValidImageContentForMimeType(buffer, resolution.mimeType)) {
    return undefined;
  }
  return `data:${resolution.mimeType};base64,${buffer.toString("base64")}`;
}

/**
 * Resolve the images of one assistant message read from a federation peer.
 * The owner already materialized the message's local and Markdown-linked
 * images when it served the thread, and the remote client rewrote them to
 * `pwragent-image://federation/...` URLs. Those name files on the owner's
 * disk, so their bytes come back through `readOwnerImage` and leave here as
 * data URLs. Nothing is resolved against this instance's filesystem: a
 * `/tmp` path in a peer's message names a file on the peer.
 */
export async function materializeFederatedTranscriptMessageImagesForMessaging(
  message: AppServerThreadMessage,
  instanceId: FederationInstanceId,
  readOwnerImage: (
    request: FederatedTranscriptImageRequest,
  ) => Promise<FederatedTranscriptImageResponse>,
): Promise<AppServerThreadImagePart[]> {
  return await resolveMessageImagePartsForMessaging(
    message,
    async (url) => await federatedTranscriptImageUrlForMessaging(
      url,
      instanceId,
      readOwnerImage,
    ),
  );
}

async function federatedTranscriptImageUrlForMessaging(
  url: string,
  instanceId: FederationInstanceId,
  readOwnerImage: (
    request: FederatedTranscriptImageRequest,
  ) => Promise<FederatedTranscriptImageResponse>,
): Promise<string | undefined> {
  if (url.startsWith("data:image/") || /^https:\/\//iu.test(url)) {
    return url;
  }

  const request = decodeFederatedTranscriptImageProtocolRequest(url);
  if (!request || request.instanceId !== instanceId) {
    return undefined;
  }

  let image: { bytes: Buffer; mimeType: string } | undefined;
  try {
    image = decodeFederatedTranscriptImageResponse(await readOwnerImage(request));
  } catch {
    return undefined;
  }
  // Providers decode these themselves, so only the types this module can
  // name an extension for leave as data URLs.
  if (!image || !DATA_IMAGE_EXTENSIONS.has(image.mimeType)) {
    return undefined;
  }
  return `data:${image.mimeType};base64,${image.bytes.toString("base64")}`;
}

/** The trust check every consumer applies to a peer's image bytes. */
export function decodeFederatedTranscriptImageResponse(
  remote: FederatedTranscriptImageResponse,
): { bytes: Buffer; mimeType: string } | undefined {
  if (
    !remote
    || typeof remote !== "object"
    || typeof remote.mimeType !== "string"
    || typeof remote.dataBase64 !== "string"
    || remote.dataBase64.length === 0
    || remote.dataBase64.length > MAX_FEDERATED_IMAGE_BASE64_CHARS
  ) {
    return undefined;
  }
  // Exact canonical MIME match prevents parameter/whitespace/CRLF injection
  // (for example, `image/svg+xml; charset=utf-8` bypassing the SVG CSP guard).
  const mimeType = remote.mimeType.toLowerCase();
  if (!ALLOWED_FEDERATED_IMAGE_MIME_TYPES.has(mimeType)) {
    return undefined;
  }
  const bytes = Buffer.from(remote.dataBase64, "base64");
  if (
    bytes.byteLength === 0
    || bytes.byteLength > MAX_TRANSCRIPT_IMAGE_BYTES
    || !isValidImageContentForMimeType(bytes, mimeType)
  ) {
    return undefined;
  }
  return { bytes, mimeType };
}

async function materializeTranscriptEntryImageUrls(
  entry: AppServerThreadEntry,
  response: AppServerReadThreadResponse,
  deps: TranscriptImageMaterializerDependencies,
  materializedFileWrites: Map<string, Promise<void>>,
  pwrSnapImages: PwrSnapImageMaterializations,
  markdownLinkImageResolutions: Map<string, Promise<TranscriptImageFileResolution>>,
  materializedMarkdownLinkedImages: Map<
    string,
    Promise<MaterializedMarkdownLinkedImage | undefined>
  >,
  resolveApprovedLocalImageRoots: ApprovedLocalImageRootResolver,
): Promise<AppServerThreadEntry> {
  if (entry.type === "activity") {
    return { ...entry, details: await Promise.all(entry.details.map(async (detail) => ({
      ...detail,
      ...(detail.images ? { images: (await Promise.all(detail.images.map(async (image) => {
        // Native imageView placeholders name a local file in both fields.
        // Retain it through the linked-image cache, keyed by the stable item id.
        if (image.sourceUrl === image.url && isFileImageUrl(image.url)) {
          const sourcePath = localImageLinkPath(image.url);
          if (!sourcePath) return undefined;
          const retained = await materializeMarkdownLinkedImage(
            detail.id ?? entry.id, sourcePath, response, deps, materializedFileWrites,
            markdownLinkImageResolutions, materializedMarkdownLinkedImages,
            resolveApprovedLocalImageRoots,
          );
          return retained ? { ...image, ...retained } : undefined;
        }
        return await materializeTranscriptMessagePartImageUrl(image, response, deps,
          materializedFileWrites, pwrSnapImages) as AppServerThreadImagePart;
      }))).filter((image): image is AppServerThreadImagePart => image !== undefined) } : {}),
    }))) };
  }
  if (entry.type !== "message") {
    return entry;
  }

  return (await materializeTranscriptMessageImageUrls(
    entry,
    response,
    deps,
    materializedFileWrites,
    pwrSnapImages,
    markdownLinkImageResolutions,
    materializedMarkdownLinkedImages,
    resolveApprovedLocalImageRoots,
  )) as AppServerThreadMessageEntry;
}

async function materializeTranscriptMessageImageUrls<T extends AppServerThreadMessage>(
  message: T,
  response: AppServerReadThreadResponse,
  deps: TranscriptImageMaterializerDependencies,
  materializedFileWrites: Map<string, Promise<void>>,
  pwrSnapImages: PwrSnapImageMaterializations,
  markdownLinkImageResolutions: Map<string, Promise<TranscriptImageFileResolution>>,
  materializedMarkdownLinkedImages: Map<
    string,
    Promise<MaterializedMarkdownLinkedImage | undefined>
  >,
  resolveApprovedLocalImageRoots: ApprovedLocalImageRootResolver,
): Promise<T> {
  const messageWithMarkdownLinkImages = await appendMarkdownLinkImageParts(
    message,
    response,
    deps,
    materializedFileWrites,
    markdownLinkImageResolutions,
    materializedMarkdownLinkedImages,
    resolveApprovedLocalImageRoots,
  );
  if (
    !messageWithMarkdownLinkImages.parts?.some(
      (part) => part.type === "image" && isMaterializableImageUrl(part.url),
    )
  ) {
    return messageWithMarkdownLinkImages;
  }

  return {
    ...messageWithMarkdownLinkImages,
    parts: await Promise.all(
      messageWithMarkdownLinkImages.parts.map((part) =>
        materializeTranscriptMessagePartImageUrl(
          part,
          response,
          deps,
          materializedFileWrites,
          pwrSnapImages,
        ),
      ),
    ),
  };
}

async function materializeTranscriptMessagePartImageUrl(
  part: AppServerThreadMessagePart,
  response: AppServerReadThreadResponse,
  deps: TranscriptImageMaterializerDependencies,
  materializedFileWrites: Map<string, Promise<void>>,
  pwrSnapImages: PwrSnapImageMaterializations,
): Promise<AppServerThreadMessagePart> {
  if (part.type !== "image") {
    return part;
  }

  let sourcePath: string | undefined;
  try {
    sourcePath = isFileImageUrl(part.url)
      ? fileURLToPath(part.url)
      : decodeTranscriptImageProtocolRequest(part.url);
  } catch {
    // A provider filename can contain an unescaped percent or separator.
    // Keep this unusable image from rejecting the rest of the conversation.
    return part;
  }
  if (sourcePath) {
    const owner = { backend: response.backend, threadId: response.threadId };
    const retained = isThreadAssetPath(sourcePath, owner)
      ? sourcePath
      : await deps.retainLocalImage?.(sourcePath, owner);
    return {
      ...part,
      url: retained
        ? toTranscriptImageProtocolUrl(pathToFileURL(retained).toString())
        : isFileImageUrl(part.url) ? toTranscriptImageProtocolUrl(part.url) : part.url,
    };
  }

  const dataImage = parseSupportedImageDataUrl(part.url);
  if (dataImage) {
    return await materializeTranscriptImagePart(
      part,
      dataImage,
      response,
      deps,
      materializedFileWrites,
    );
  }

  if (isLegacyPwrSnapMediaUrl(part.url)) {
    return { ...part, unavailableReason: LEGACY_PWRSNAP_MEDIA_REASON };
  }
  if (!isPwrSnapResourceUri(part.url)) {
    return part;
  }
  let materialized = pwrSnapImages.get(part.url);
  if (!materialized) {
    materialized = materializePwrSnapImage(part.url, response, deps);
    pwrSnapImages.set(part.url, materialized);
  }
  const result = await materialized;
  return "url" in result
    ? { ...part, url: result.url }
    : { ...part, unavailableReason: result.unavailableReason };
}

/**
 * A `pwrsnap://` link becomes a file in the thread's image cache the first
 * time its session can provide it. The cache is keyed by the link, so the
 * image keeps rendering after that session ends. A link with no cached copy
 * and no live session is shown as unavailable; it is not retried.
 */
async function materializePwrSnapImage(
  uri: string,
  response: AppServerReadThreadResponse,
  deps: TranscriptImageMaterializerDependencies,
): Promise<{ url: string } | { unavailableReason: string }> {
  const root = deps.resolveRoot({ backend: response.backend, threadId: response.threadId });
  const stem = `pwrsnap-${createHash("sha256").update(uri).digest("hex")}`;
  const candidates = [...new Set(DATA_IMAGE_EXTENSIONS.values())]
    .map((extension) => path.join(root, `${stem}.${extension}`));
  const usable = await Promise.all(candidates.map(isUsableCachedImage));
  const cached = candidates.find((_, index) => usable[index]);
  if (cached) {
    return { url: toTranscriptImageProtocolUrl(pathToFileURL(cached).toString()) };
  }

  let read: PwrSnapMediaRead;
  try {
    read = await deps.readPwrSnapMedia({ backend: response.backend, threadId: response.threadId, uri });
  } catch {
    read = { ok: false, reason: "failed" };
  }
  if (!read.ok) {
    return {
      unavailableReason: read.reason === "session-ended"
        ? PWRSNAP_SESSION_ENDED_REASON
        : PWRSNAP_READ_FAILED_REASON,
    };
  }
  const extension = DATA_IMAGE_EXTENSIONS.get(read.mimeType);
  const buffer = Buffer.from(read.dataBase64, "base64");
  if (!extension || buffer.byteLength === 0 || buffer.byteLength > MAX_TRANSCRIPT_IMAGE_BYTES) {
    return { unavailableReason: PWRSNAP_READ_FAILED_REASON };
  }
  try {
    await deps.mkdir(root, { recursive: true });
    const filePath = path.join(root, `${stem}.${extension}`);
    await deps.writeFile(filePath, buffer);
    return { url: toTranscriptImageProtocolUrl(pathToFileURL(filePath).toString()) };
  } catch {
    return { unavailableReason: PWRSNAP_READ_FAILED_REASON };
  }
}

async function materializeTranscriptImagePart(
  part: AppServerThreadImagePart,
  image: MaterializedTranscriptImage,
  response: AppServerReadThreadResponse,
  deps: TranscriptImageMaterializerDependencies,
  materializedFileWrites: Map<string, Promise<void>>,
): Promise<AppServerThreadImagePart> {
  const root = deps.resolveRoot({
    backend: response.backend,
    threadId: response.threadId,
  });
  try {
    await deps.mkdir(root, { recursive: true });
    const filePath = path.join(root, `${image.sha256}.${image.extension}`);
    let writePromise = materializedFileWrites.get(filePath);
    if (!writePromise) {
      writePromise = deps.writeFile(filePath, image.buffer).then(() => undefined);
      materializedFileWrites.set(filePath, writePromise);
    }
    await writePromise;

    return {
      ...part,
      url: toTranscriptImageProtocolUrl(pathToFileURL(filePath).toString()),
    };
  } catch {
    return part;
  }
}

async function appendMarkdownLinkImageParts<T extends AppServerThreadMessage>(
  message: T,
  response: AppServerReadThreadResponse,
  deps: TranscriptImageMaterializerDependencies,
  materializedFileWrites: Map<string, Promise<void>>,
  markdownLinkImageResolutions: Map<string, Promise<TranscriptImageFileResolution>>,
  materializedMarkdownLinkedImages: Map<
    string,
    Promise<MaterializedMarkdownLinkedImage | undefined>
  >,
  resolveApprovedLocalImageRoots: ApprovedLocalImageRootResolver,
): Promise<T> {
  const textParts = message.parts?.filter(
    (part): part is Extract<AppServerThreadMessagePart, { type: "text" }> =>
      part.type === "text",
  ) ?? (message.text ? [{ type: "text", text: message.text }] : []);
  // Codex replays and item/completed events hold only finished messages.
  const linkedImages = textParts.flatMap((part) => extractMarkdownLinkedImageParts(
    message.role === "assistant" ? renderCodexInlineDirectives(part.text, { complete: true }) : part.text,
  ));
  if (linkedImages.length === 0) {
    return message;
  }
  // A relative link names a file in the thread's working directory, the
  // same base the renderer resolves relative file links against.
  const relativeLinkBase = linkedImages.some((link) => link.relativePath !== undefined)
    ? await resolveApprovedLocalImageRoots.relativeLinkBase()
    : undefined;
  const imageLinks = linkedImages.flatMap((link) => {
    if (link.sourcePath !== undefined) {
      return [{ alt: link.alt, sourcePath: link.sourcePath }];
    }
    return relativeLinkBase
      ? [{ alt: link.alt, sourcePath: path.resolve(relativeLinkBase, link.relativePath) }]
      : [];
  });

  const existingParts = message.parts ?? textParts;
  const existingSourceUrls = new Set<string>();
  const nativeFiles = new Map<string, number>();
  existingParts.forEach((part, index) => {
    if (part.type !== "image") return;
    if (part.sourceUrl) existingSourceUrls.add(part.sourceUrl);
    if (isFileImageUrl(part.url)) nativeFiles.set(part.url, index);
  });
  let updatedParts: AppServerThreadMessagePart[] | undefined;
  const imageParts: AppServerThreadImagePart[] = [];

  for (const imageLink of imageLinks) {
    const image = await materializeMarkdownLinkedImage(
      message.id,
      imageLink.sourcePath,
      response,
      deps,
      materializedFileWrites,
      markdownLinkImageResolutions,
      materializedMarkdownLinkedImages,
      resolveApprovedLocalImageRoots,
    );
    if (!image) {
      continue;
    }

    if (existingSourceUrls.has(image.sourceUrl)) {
      continue;
    }
    existingSourceUrls.add(image.sourceUrl);
    const nativeIndex = nativeFiles.get(image.sourceUrl);
    if (nativeIndex !== undefined) {
      // A native file and its Markdown embed share one tile. Keep its
      // metadata and position, but use the approved snapshot and source
      // identity so it remains placeable after the original disappears.
      const part = existingParts[nativeIndex];
      if (part.type === "image" && !part.sourceUrl) {
        updatedParts ??= [...existingParts];
        updatedParts[nativeIndex] = { ...part, url: image.url, sourceUrl: image.sourceUrl };
      }
      continue;
    }
    imageParts.push({
      type: "image",
      url: image.url,
      sourceUrl: image.sourceUrl,
      alt: imageLink.alt || path.basename(imageLink.sourcePath),
    });
  }

  if (!updatedParts && imageParts.length === 0) {
    return message;
  }

  return {
    ...message,
    parts: [...(updatedParts ?? existingParts), ...imageParts],
  };
}

async function materializeMarkdownLinkedImage(
  messageId: string,
  sourcePath: string,
  response: AppServerReadThreadResponse,
  deps: TranscriptImageMaterializerDependencies,
  materializedFileWrites: Map<string, Promise<void>>,
  resolutions: Map<string, Promise<TranscriptImageFileResolution>>,
  materializedImages: Map<string, Promise<MaterializedMarkdownLinkedImage | undefined>>,
  resolveApprovedLocalImageRoots: ApprovedLocalImageRootResolver,
): Promise<MaterializedMarkdownLinkedImage | undefined> {
  const associationKey = markdownLinkedImageAssociationKey(messageId, sourcePath);
  const existing = materializedImages.get(associationKey);
  if (existing) {
    return await existing;
  }

  const materialization = materializeMarkdownLinkedImageOnce(
    messageId,
    sourcePath,
    response,
    deps,
    materializedFileWrites,
    resolutions,
    resolveApprovedLocalImageRoots,
  );
  materializedImages.set(associationKey, materialization);
  return await materialization;
}

async function materializeMarkdownLinkedImageOnce(
  messageId: string,
  sourcePath: string,
  response: AppServerReadThreadResponse,
  deps: TranscriptImageMaterializerDependencies,
  materializedFileWrites: Map<string, Promise<void>>,
  resolutions: Map<string, Promise<TranscriptImageFileResolution>>,
  resolveApprovedLocalImageRoots: ApprovedLocalImageRootResolver,
): Promise<MaterializedMarkdownLinkedImage | undefined> {
  let sourceUrl: string;
  try {
    sourceUrl = pathToFileURL(sourcePath).toString();
  } catch {
    return undefined;
  }
  const cachedImage = await readCachedMarkdownLinkedImage(
    messageId,
    sourceUrl,
    sourcePath,
    response,
    deps,
  );
  if (cachedImage) {
    return cachedImage;
  }

  const approvedLocalImageRoots = await resolveApprovedLocalImageRoots();
  const resolution = await resolveMarkdownLinkedImage(
    sourcePath,
    deps,
    resolutions,
    approvedLocalImageRoots,
  );
  if (!resolution.ok) {
    return undefined;
  }

  const image = await readMarkdownLinkedTranscriptImage(resolution);
  if (!image) {
    return undefined;
  }

  return await writeCachedMarkdownLinkedImage(
    messageId,
    sourceUrl,
    image,
    response,
    deps,
    materializedFileWrites,
  );
}

async function readCachedMarkdownLinkedImage(
  messageId: string,
  sourceUrl: string,
  sourcePath: string,
  response: AppServerReadThreadResponse,
  deps: TranscriptImageMaterializerDependencies,
): Promise<MaterializedMarkdownLinkedImage | undefined> {
  const mimeType = mimeTypeForImagePath(sourcePath);
  const extension = mimeType ? DATA_IMAGE_EXTENSIONS.get(mimeType) : undefined;
  if (!extension) {
    return undefined;
  }

  const filePath = markdownLinkedImageCachePath(
    messageId,
    sourceUrl,
    extension,
    response,
    deps,
  );
  if (!await isUsableCachedImage(filePath)) {
    const adopted = await adoptSiblingCachedMarkdownLinkedImage(filePath, response, deps);
    if (!adopted) {
      return undefined;
    }
  }

  return {
    sourceUrl,
    url: toTranscriptImageProtocolUrl(pathToFileURL(filePath).toString()),
  };
}

async function isUsableCachedImage(filePath: string): Promise<boolean> {
  try {
    const { handle, stats } = await openSafeRegularFile(filePath);
    await handle.close().catch(() => undefined);
    return stats.isFile()
      && stats.size > 0
      && stats.size <= MAX_TRANSCRIPT_IMAGE_BYTES;
  } catch {
    return false;
  }
}

/**
 * Copies another profile's snapshot of this message's linked image into the
 * active profile's cache. The cache name hashes the message id and source URL,
 * so a match is the same link in the same message, captured when its source
 * still existed. It is copied rather than referenced so the image outlives
 * that profile.
 */
async function adoptSiblingCachedMarkdownLinkedImage(
  filePath: string,
  response: AppServerReadThreadResponse,
  deps: TranscriptImageMaterializerDependencies,
): Promise<boolean> {
  const expectedMimeType = mimeTypeForImagePath(filePath);
  if (!expectedMimeType) {
    return false;
  }
  const request = { backend: response.backend, threadId: response.threadId };
  const siblingRoots = await deps.resolveSiblingRoots?.(request) ?? [];
  for (const siblingRoot of siblingRoots) {
    const siblingPath = path.join(siblingRoot, path.basename(filePath));
    // Open with O_NOFOLLOW | O_NONBLOCK and validate the bytes: a symlink or
    // disguised non-image here must never be laundered into the active cache.
    let bytes: Buffer;
    try {
      ({ bytes } = await readSafeRegularFileBounded(siblingPath, {
        maxBytes: MAX_TRANSCRIPT_IMAGE_BYTES,
        minBytes: 1,
      }));
    } catch {
      continue;
    }
    if (!isValidImageContentForMimeType(bytes, expectedMimeType)) {
      continue;
    }
    // Staged and renamed, so a concurrent read never finds a partial copy at
    // the cache path and serves it as complete.
    const stagingPath = `${filePath}.${randomUUID()}.adopting`;
    try {
      await deps.mkdir(path.dirname(filePath), { recursive: true });
      await writeFile(stagingPath, bytes, { mode: 0o600, flag: "wx" });
      await rename(stagingPath, filePath);
      return true;
    } catch {
      await rm(stagingPath, { force: true }).catch(() => undefined);
      return false;
    }
  }
  return false;
}

async function writeCachedMarkdownLinkedImage(
  messageId: string,
  sourceUrl: string,
  image: MaterializedTranscriptImage,
  response: AppServerReadThreadResponse,
  deps: TranscriptImageMaterializerDependencies,
  materializedFileWrites: Map<string, Promise<void>>,
): Promise<MaterializedMarkdownLinkedImage | undefined> {
  const root = deps.resolveRoot({
    backend: response.backend,
    threadId: response.threadId,
  });
  const filePath = markdownLinkedImageCachePath(
    messageId,
    sourceUrl,
    image.extension,
    response,
    deps,
  );
  try {
    await deps.mkdir(root, { recursive: true });
    let writePromise = materializedFileWrites.get(filePath);
    if (!writePromise) {
      writePromise = deps.writeFile(filePath, image.buffer).then(() => undefined);
      materializedFileWrites.set(filePath, writePromise);
    }
    await writePromise;
  } catch {
    return undefined;
  }

  return {
    sourceUrl,
    url: toTranscriptImageProtocolUrl(pathToFileURL(filePath).toString()),
  };
}

function markdownLinkedImageCachePath(
  messageId: string,
  sourceUrl: string,
  extension: string,
  response: AppServerReadThreadResponse,
  deps: TranscriptImageMaterializerDependencies,
): string {
  const root = deps.resolveRoot({
    backend: response.backend,
    threadId: response.threadId,
  });
  const associationHash = createHash("sha256")
    .update(markdownLinkedImageAssociationKey(messageId, sourceUrl))
    .digest("hex");
  return path.join(root, `markdown-${associationHash}.${extension}`);
}

function markdownLinkedImageAssociationKey(
  messageId: string,
  source: string,
): string {
  return `${messageId}\0${source}`;
}

async function readMarkdownLinkedTranscriptImage(
  resolution: Extract<TranscriptImageFileResolution, { ok: true }>,
): Promise<MaterializedTranscriptImage | undefined> {
  const extension = DATA_IMAGE_EXTENSIONS.get(resolution.mimeType);
  if (!extension) {
    return undefined;
  }

  let buffer: Buffer;
  try {
    ({ bytes: buffer } = await readSafeRegularFileBounded(resolution.path, {
      maxBytes: MAX_TRANSCRIPT_IMAGE_BYTES,
      minBytes: 1,
    }));
  } catch {
    return undefined;
  }
  if (!isValidImageContentForMimeType(buffer, resolution.mimeType)) {
    return undefined;
  }

  return {
    buffer,
    extension,
    mimeType: resolution.mimeType,
    sha256: createHash("sha256").update(buffer).digest("hex"),
  };
}

function resolveMarkdownLinkedImage(
  sourcePath: string,
  deps: TranscriptImageMaterializerDependencies,
  resolutions: Map<string, Promise<TranscriptImageFileResolution>>,
  approvedLocalImageRoots: readonly string[] | undefined,
): Promise<TranscriptImageFileResolution> {
  const existing = resolutions.get(sourcePath);
  if (existing) {
    return existing;
  }

  const resolution = deps.resolveLocalImageLink(sourcePath, {
    additionalAllowedRoots: approvedLocalImageRoots,
  }).catch(() => ({
    ok: false as const,
    status: 500,
    message: "could not resolve Markdown-linked image",
  }));
  resolutions.set(sourcePath, resolution);
  return resolution;
}

function readCompletedItemImageParts(
  value: unknown,
  normalizeUrl?: (url: string) => string | undefined,
): AppServerThreadImagePart[] {
  if (!Array.isArray(value)) {
    return [];
  }
  const images: AppServerThreadImagePart[] = [];
  for (const candidate of value) {
    if (!candidate || typeof candidate !== "object" || Array.isArray(candidate)) {
      continue;
    }
    const part = candidate as Record<string, unknown>;
    if (part.type !== "image" || typeof part.url !== "string" || !part.url.trim()) {
      continue;
    }
    const url = normalizeUrl ? normalizeUrl(part.url) : part.url;
    if (!url) {
      continue;
    }
    const width = typeof part.width === "number" && Number.isFinite(part.width) && part.width > 0
      ? part.width
      : undefined;
    const height = typeof part.height === "number" && Number.isFinite(part.height) && part.height > 0
      ? part.height
      : undefined;
    images.push({
      type: "image",
      url,
      ...(typeof part.alt === "string" && part.alt ? { alt: part.alt } : {}),
      ...(typeof part.sourceUrl === "string" && part.sourceUrl ? { sourceUrl: part.sourceUrl } : {}),
      ...(width !== undefined ? { width } : {}),
      ...(height !== undefined ? { height } : {}),
      ...(typeof part.unavailableReason === "string" && part.unavailableReason
        ? { unavailableReason: part.unavailableReason }
        : {}),
    });
  }
  return images;
}

function dedupeImagePartsByUrl(
  parts: readonly AppServerThreadImagePart[],
): AppServerThreadImagePart[] {
  const seen = new Set<string>();
  const result: AppServerThreadImagePart[] = [];
  for (const part of parts) {
    if (seen.has(part.url)) {
      continue;
    }
    seen.add(part.url);
    result.push(part);
  }
  return result;
}

type MdastLikeNode = {
  type: string;
  url?: string;
  alt?: string | null;
  value?: string;
  identifier?: string;
  children?: MdastLikeNode[];
  position?: {
    start?: { offset?: number };
    end?: { offset?: number };
  };
};

function sourceSliceForMdastNode(text: string, node: MdastLikeNode): string | undefined {
  const start = node.position?.start?.offset;
  const end = node.position?.end?.offset;
  if (typeof start !== "number" || typeof end !== "number" || start < 0 || end < start) {
    return undefined;
  }
  return text.slice(start, end);
}

function windowsDestinationFromInlineSource(source: string | undefined): string | undefined {
  const destination = extractInlineMarkdownDestination(source);
  return destination
    && destination.includes("\\")
    && isWindowsFilesystemPath(safelyDecodeUriComponent(destination))
    ? destination
    : undefined;
}

function windowsDestinationFromDefinitionSource(source: string | undefined): string | undefined {
  const match = /^\s*\[[^\]]+\]:\s*(?:<([^>\r\n]+)>|(\S+))/.exec(source ?? "");
  const destination = match?.[1] ?? match?.[2];
  return destination
    && destination.includes("\\")
    && isWindowsFilesystemPath(safelyDecodeUriComponent(destination))
    ? destination
    : undefined;
}

function mdastNodeText(node: MdastLikeNode): string {
  if (typeof node.value === "string") {
    return node.value;
  }
  if (typeof node.alt === "string") {
    return node.alt;
  }
  if (Array.isArray(node.children)) {
    return node.children.map(mdastNodeText).join("");
  }
  return "";
}

const IMAGE_EXTENSION_HINT_PATTERN = /\.(?:avif|bmp|gif|jpe?g|png|svg|webp)/i;

type MarkdownLinkedImageReference =
  | { alt?: string; sourcePath: string; relativePath?: undefined }
  | { alt?: string; sourcePath?: undefined; relativePath: string };

function extractMarkdownLinkedImageParts(text: string): MarkdownLinkedImageReference[] {
  // Every CommonMark inline link/image, reference definition, or file://
  // autolink contains `](`, `]:`, or `<file://`, and every materialized local
  // image path carries a supported image extension (or percent-encoded bytes).
  if (
    (!text.includes("](") && !text.includes("]:") && !/<file:\/\//i.test(text))
    || (!IMAGE_EXTENSION_HINT_PATTERN.test(text) && !/%[0-9a-f]{2}/i.test(text))
  ) {
    return [];
  }

  const tree = fromMarkdown(text) as unknown as MdastLikeNode;
  const definitions = new Map<string, string>();
  const collectDefinitions = (node: MdastLikeNode): void => {
    if (node.type === "definition" && typeof node.identifier === "string" && typeof node.url === "string") {
      const key = node.identifier.toLowerCase();
      if (!definitions.has(key)) {
        const destination = windowsDestinationFromDefinitionSource(sourceSliceForMdastNode(text, node))
          ?? node.url;
        definitions.set(key, destination);
      }
    }
    if (Array.isArray(node.children)) {
      for (const child of node.children) {
        collectDefinitions(child);
      }
    }
  };
  collectDefinitions(tree);

  const output: MarkdownLinkedImageReference[] = [];
  const pushDestination = (destination: string, alt: string | undefined): void => {
    const trimmedAlt = alt?.trim() || undefined;
    const sourcePath = localImageLinkPath(destination);
    if (sourcePath) {
      if (mimeTypeForImagePath(sourcePath)) {
        output.push({ alt: trimmedAlt, sourcePath });
      }
      return;
    }
    const relativePath = relativeImageLinkPath(destination);
    if (relativePath && mimeTypeForImagePath(relativePath)) {
      output.push({ alt: trimmedAlt, relativePath });
    }
  };

  const walk = (node: MdastLikeNode): void => {
    if (node.type === "link" || node.type === "image") {
      const destination = windowsDestinationFromInlineSource(sourceSliceForMdastNode(text, node))
        ?? (typeof node.url === "string" ? node.url : "");
      const alt = node.type === "image"
        ? (typeof node.alt === "string" ? node.alt : undefined)
        : mdastNodeText(node);
      pushDestination(destination, alt);
    } else if (node.type === "linkReference" || node.type === "imageReference") {
      const destination = typeof node.identifier === "string"
        ? definitions.get(node.identifier.toLowerCase())
        : undefined;
      if (destination) {
        const alt = node.type === "imageReference"
          ? (typeof node.alt === "string" ? node.alt : undefined)
          : mdastNodeText(node);
        pushDestination(destination, alt);
      }
    }
    if (Array.isArray(node.children)) {
      for (const child of node.children) {
        walk(child);
      }
    }
  };
  walk(tree);

  return output;
}

function stripOptionalFileLineSuffix(filePath: string): string {
  const match = /:(\d+)(?::(\d+))?$/.exec(filePath);
  return match ? filePath.slice(0, match.index) : filePath;
}

function localImageLinkPath(destination: string): string | undefined {
  const trimmed = destination.trim();
  if (/^file:\/\//i.test(trimmed)) {
    try {
      const parsed = new URL(trimmed);
      if (parsed.protocol !== "file:") {
        return undefined;
      }
      parsed.search = "";
      parsed.hash = "";
      if (parsed.hostname.toLowerCase() === "localhost") {
        parsed.hostname = "";
      }
      const filePath = stripOptionalFileLineSuffix(fileURLToPath(parsed));
      // Keep Windows device-namespace paths raw so the safety guard rejects
      // them instead of letting `path.resolve` alter their prefix.
      if (/^[\\/]{2}[?.](?:[\\/]|$)/.test(filePath)) {
        return filePath;
      }
      return path.resolve(filePath);
    } catch {
      return undefined;
    }
  }

  const decoded = safelyDecodeUriComponent(trimmed);
  if (/^\\\\/.test(trimmed) || /^\/\/(?!\/)/.test(trimmed) || /^[\\/]{2}(?!\/)/.test(decoded)) {
    // Reject protocol-relative, mixed-slash, and UNC paths on POSIX before
    // `path.posix.resolve` can collapse `//host/share` (or `/%2fhost/share`)
    // into `/host/share`. On Windows, preserve the UNC/device path so the
    // pre-FS guard checks approved share/WSL roots and rejects device prefixes.
    if (process.platform !== "win32") {
      return undefined;
    }
    return stripOptionalFileLineSuffix(decoded);
  }

  if (path.isAbsolute(trimmed)) {
    return path.resolve(stripOptionalFileLineSuffix(decoded));
  }

  if (trimmed.startsWith("~/")) {
    return path.resolve(
      os.homedir(),
      stripOptionalFileLineSuffix(safelyDecodeUriComponent(trimmed.slice(2))),
    );
  }

  return undefined;
}

/**
 * A relative file destination such as `target/burst.svg` or `./a b.png`,
 * read the way the renderer reads a relative file link so both name the
 * same file: `burst.svg:12` and `burst.svg#L5` carry a line suffix, not a
 * scheme or fragment, and any other `#` is part of the name. URLs and
 * rooted, home, UNC, or drive paths are not relative; `localImageLinkPath`
 * owns the rooted forms. The resolved file still passes the same
 * approved-root and content checks as an absolute link.
 */
function relativeImageLinkPath(destination: string): string | undefined {
  const decoded = safelyDecodeUriComponent(destination.trim());
  const withoutLine = decoded.replace(/:\d+(?:[-:]\d+)?$/, "");
  if (
    !withoutLine
    || decoded.includes("\0")
    || /^(?:[a-z][a-z\d+.-]*:|[\\/~#?])/i.test(withoutLine)
    || path.isAbsolute(withoutLine)
  ) {
    return undefined;
  }
  const filePath = splitFileLineSuffix(decoded).path;
  return filePath && !path.isAbsolute(filePath) ? filePath : undefined;
}

function safelyDecodeUriComponent(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

type TranscriptImageUrlRewriter = (url: string) => string | undefined;

function rewriteTranscriptImageUrls(
  response: AppServerReadThreadResponse,
  rewriteUrl: TranscriptImageUrlRewriter,
): AppServerReadThreadResponse {
  return {
    ...response,
    replay: {
      ...response.replay,
      entries: response.replay.entries.map((entry) =>
        rewriteTranscriptEntryImageUrls(entry, rewriteUrl),
      ),
      messages: response.replay.messages.map((message) =>
        rewriteTranscriptMessageImageUrls(message, rewriteUrl),
      ),
    },
  };
}

function rewriteTranscriptEntryImageUrls(
  entry: AppServerThreadEntry,
  rewriteUrl: TranscriptImageUrlRewriter,
): AppServerThreadEntry {
  if (entry.type === "activity") {
    return { ...entry, details: entry.details.map((detail) => ({
      ...detail,
      ...(detail.images ? { images: detail.images.map((image) => ({
        ...image, url: rewriteUrl(image.url) ?? image.url,
      })) } : {}),
    })) };
  }
  if (entry.type !== "message") {
    return entry;
  }

  return rewriteTranscriptMessageImageUrls(
    entry,
    rewriteUrl,
  ) as AppServerThreadMessageEntry;
}

function rewriteTranscriptMessageImageUrls<T extends AppServerThreadMessage>(
  message: T,
  rewriteUrl: TranscriptImageUrlRewriter,
): T {
  let changed = false;
  const parts = message.parts?.map((part) => {
    if (part.type !== "image") {
      return part;
    }
    const url = rewriteUrl(part.url);
    if (!url || url === part.url) {
      return part;
    }
    changed = true;
    return { ...part, url };
  });

  return changed ? { ...message, parts } : message;
}

function isLocalTranscriptImageUrl(url: string): boolean {
  return parseTranscriptImageUrl(url).kind === "local-file";
}

function isFileImageUrl(url: string): boolean {
  return url.startsWith("file://");
}

function isMaterializableImageUrl(url: string): boolean {
  const parsed = parseTranscriptImageUrl(url);
  switch (parsed.kind) {
    case "local-file":
      return true;
    case "inline-data":
      return parsed.mimeType.startsWith("image/");
    case "federated":
    case "malformed-protocol":
    case "blob":
      return false;
    case "remote-http":
      return isLegacyPwrSnapMediaUrl(url);
    case "file":
      return isFileImageUrl(url);
    case "other":
      return isPwrSnapResourceUri(url);
    default:
      return assertNever(parsed, "isMaterializableImageUrl");
  }
}

export function transcriptImageResponse(
  bytes: Uint8Array,
  mimeType: string,
): Response {
  return new Response(new Uint8Array(bytes), {
    headers: {
      "cache-control": "public, max-age=31536000, immutable",
      "content-type": mimeType,
      ...(mimeType === "image/svg+xml"
        ? { "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; sandbox" }
        : {}),
    },
  });
}

export function decodeFederatedTranscriptImageProtocolRequest(
  requestUrl: string,
): FederatedTranscriptImageRequest | undefined {
  const parsed = parseTranscriptImageUrl(requestUrl);
  if (parsed.kind !== "federated" || !parsed.ownerImage) {
    return undefined;
  }
  return {
    instanceId: parsed.instanceId,
    url: parsed.ownerImageUrl,
    ...(parsed.preview ? { preview: true } : {}),
  };
}

export async function resolveTranscriptImageProtocolRequest(
  requestUrl: string,
  options?: TranscriptImageProtocolOptions,
): Promise<TranscriptImageFileResolution> {
  const sourcePath = decodeTranscriptImageProtocolRequest(requestUrl);
  if (!sourcePath) {
    return { ok: false, status: 400, message: "invalid transcript image URL" };
  }

  return await resolveTranscriptImageFile(sourcePath, options);
}

export async function readTranscriptImageProtocolRequest(
  requestUrl: string,
  options?: TranscriptImageProtocolOptions & {
    /** Send a copy scaled to the inline frame when that is smaller. */
    preview?: boolean;
  },
): Promise<FederatedTranscriptImageResponse> {
  const resolution = await resolveTranscriptImageProtocolRequest(
    requestUrl,
    options,
  );
  if (!resolution.ok) {
    throw new Error(resolution.message);
  }

  let bytes: Buffer;
  try {
    ({ bytes } = await readSafeRegularFileBounded(resolution.path, {
      maxBytes: MAX_TRANSCRIPT_IMAGE_BYTES,
      minBytes: 1,
    }));
  } catch (error) {
    if (error instanceof SafeFileReadError) {
      throw new Error("transcript image size is not supported", { cause: error });
    }
    throw error;
  }
  if (!isValidImageContentForMimeType(bytes, resolution.mimeType)) {
    throw new Error("unsupported transcript image content");
  }
  const preview = options?.preview
    ? await encodeTranscriptImagePreview({ bytes, mimeType: resolution.mimeType })
    : undefined;
  if (preview) {
    return {
      dataBase64: preview.bytes.toString("base64"),
      mimeType: preview.mimeType,
      preview: true,
    };
  }
  return {
    dataBase64: bytes.toString("base64"),
    mimeType: resolution.mimeType,
  };
}

/** Match the image protocol's approved local roots or federation trust checks before exposing bytes. */
export async function readTranscriptImageForRenderer(
  requestUrl: string,
  options?: TranscriptImageProtocolOptions & TranscriptImageProtocolInstallOptions,
): Promise<FederatedTranscriptImageResponse> {
  const parsed = parseTranscriptImageUrl(requestUrl);
  switch (parsed.kind) {
    case "federated": {
      if (!parsed.ownerImage) {
        throw new Error("Only local or federated transcript images can be read");
      }
      if (!options?.resolveFederatedImage) {
        throw new Error("Federated transcript image transport unavailable");
      }
      const image = decodeFederatedTranscriptImageResponse(
        await options.resolveFederatedImage({
          instanceId: parsed.instanceId,
          url: parsed.ownerImageUrl,
          ...(parsed.preview ? { preview: true } : {}),
        }),
      );
      if (!image) {
        throw new Error("Invalid federated transcript image response");
      }
      return {
        dataBase64: image.bytes.toString("base64"),
        mimeType: image.mimeType,
      };
    }
    case "local-file": {
      const resolution = await resolveTranscriptImageProtocolRequest(requestUrl, options);
      if (!resolution.ok) throw new Error(resolution.message);

      let bytes: Buffer;
      try {
        ({ bytes } = await readSafeRegularFileBounded(resolution.path, {
          maxBytes: MAX_TRANSCRIPT_IMAGE_BYTES,
          minBytes: 1,
        }));
      } catch (error) {
        if (error instanceof SafeFileReadError) {
          throw new Error("Transcript image size is not supported", { cause: error });
        }
        throw error;
      }
      if (!isValidImageContentForMimeType(bytes, resolution.mimeType)) {
        throw new Error("Unsupported transcript image content");
      }
      return {
        dataBase64: bytes.toString("base64"),
        mimeType: resolution.mimeType,
      };
    }
    case "malformed-protocol":
    case "file":
    case "inline-data":
    case "remote-http":
    case "blob":
    case "other":
      throw new Error("Only local or federated transcript images can be read");
    default:
      return assertNever(parsed, "readTranscriptImageForRenderer");
  }
}

function decodeTranscriptImageProtocolRequest(requestUrl: string): string | undefined {
  const parsed = parseTranscriptImageUrl(requestUrl);
  if (parsed.kind !== "local-file" || !parsed.fileUrl) {
    return undefined;
  }

  try {
    return fileURLToPath(parsed.fileUrl);
  } catch {
    return undefined;
  }
}

type TranscriptImageRootCache = {
  canonicalPwragentRoots?: Promise<string[]>;
  canonicalCodexRoots?: Promise<string[]>;
  canonicalRootByPath: Map<string, Promise<string | undefined>>;
};

function createTranscriptImageRootCache(): TranscriptImageRootCache {
  return {
    canonicalRootByPath: new Map(),
  };
}

function getCachedCanonicalPwragentRoots(
  options?: TranscriptImageProtocolOptions,
  cache?: TranscriptImageRootCache,
): Promise<string[]> {
  if (!cache || options?.env !== undefined || options?.homeDir !== undefined) {
    return resolveCanonicalPwragentRoots({
      env: options?.env,
      homeDir: options?.homeDir,
    });
  }
  cache.canonicalPwragentRoots ??= resolveCanonicalPwragentRoots();
  return cache.canonicalPwragentRoots;
}

function getCachedCanonicalCodexRoots(
  options?: TranscriptImageProtocolOptions,
  cache?: TranscriptImageRootCache,
): Promise<string[]> {
  const resolveCodexRoots = async (): Promise<string[]> => {
    const roots = collectTranscriptImageRoots(options);
    const resolved = await Promise.all(
      roots.map((root) => realpath(root).catch(() => undefined)),
    );
    return resolved.filter((root): root is string => root !== undefined);
  };
  if (!cache || options?.env !== undefined || options?.homeDir !== undefined) {
    return resolveCodexRoots();
  }
  cache.canonicalCodexRoots ??= resolveCodexRoots();
  return cache.canonicalCodexRoots;
}

async function resolveTranscriptImageFile(
  sourcePath: string,
  options?: TranscriptImageProtocolOptions,
  rootCache?: TranscriptImageRootCache,
): Promise<TranscriptImageFileResolution> {
  const mimeType = mimeTypeForImagePath(sourcePath);
  if (!mimeType) {
    return { ok: false, status: 415, message: "unsupported transcript image type" };
  }

  const approvedRoots = options?.additionalAllowedRoots;
  const preCheck = checkHostFilePathSafety(sourcePath, {
    approvedRoots,
    allowProfileAssetSubdirectories: true,
    env: options?.env,
    homeDir: options?.homeDir,
  });
  if (!preCheck.ok) {
    return { ok: false, status: 403, message: "transcript image path is not allowed" };
  }

  let resolvedPath: string;
  try {
    resolvedPath = await realpath(sourcePath);
  } catch {
    return { ok: false, status: 404, message: "transcript image not found" };
  }

  const canonicalPwragentRoots = await getCachedCanonicalPwragentRoots(options, rootCache);
  // Only canonicalize `approvedRoots` prior to `postCheck` when `resolvedPath`
  // itself is a UNC/WSL path that needs share/distro root matching. Local
  // profile assets skip root canonicalization altogether.
  let canonicalApprovedRoots: string[] | undefined;
  if (approvedRoots?.length && (isWslUncPrefix(resolvedPath) || isNetworkUncPrefix(resolvedPath))) {
    canonicalApprovedRoots = await resolveCanonicalSafeRoots(approvedRoots, rootCache);
  }
  const postCheck = checkHostFilePathSafety(resolvedPath, {
    approvedRoots: canonicalApprovedRoots
      ? [...(approvedRoots ?? []), ...canonicalApprovedRoots]
      : approvedRoots,
    allowProfileAssetSubdirectories: true,
    env: options?.env,
    homeDir: options?.homeDir,
    canonicalPwragentRoots,
  });
  if (!postCheck.ok) {
    return { ok: false, status: 403, message: "transcript image path is not allowed" };
  }

  // Symlinks must also resolve to a supported image extension so a `.png` or
  // `.svg` link cannot point at a secret file or SQLite database.
  const resolvedMimeType = mimeTypeForImagePath(resolvedPath);
  if (!resolvedMimeType) {
    return { ok: false, status: 415, message: "unsupported transcript image type" };
  }

  if (
    !(await isAllowedTranscriptImagePath(
      resolvedPath,
      options,
      canonicalPwragentRoots,
      canonicalApprovedRoots,
      rootCache,
    ))
  ) {
    return { ok: false, status: 403, message: "transcript image path is not allowed" };
  }

  // Probe the header via O_RDONLY | O_NOFOLLOW | O_NONBLOCK + fstat().isFile()
  // so FIFOs/devices cannot hang and disguised non-image files are rejected.
  // Read `SVG_HEADER_PROBE_BYTES + 1` for SVGs so `isValidSvgContent` can tell
  // when a valid opening `<svg ...>` tag continues past the 4 KiB window.
  const probeBytes = resolvedMimeType === "image/svg+xml"
    ? SVG_HEADER_PROBE_BYTES + 1
    : RASTER_HEADER_PROBE_BYTES;
  let probe: { bytes: Buffer; stats: Awaited<ReturnType<typeof stat>> };
  try {
    probe = await readSafeRegularFilePrefix(resolvedPath, probeBytes);
  } catch {
    return { ok: false, status: 404, message: "transcript image not found" };
  }
  if (probe.stats.size === 0 || probe.stats.size > MAX_TRANSCRIPT_IMAGE_BYTES) {
    return { ok: false, status: 415, message: "unsupported transcript image type" };
  }
  if (!isValidImageContentForMimeType(probe.bytes, resolvedMimeType)) {
    return { ok: false, status: 415, message: "unsupported transcript image type" };
  }

  return { ok: true, path: resolvedPath, mimeType: resolvedMimeType };
}

async function resolveCanonicalSafeRoots(
  roots?: readonly string[],
  cache?: TranscriptImageRootCache,
): Promise<string[]> {
  if (!roots?.length) {
    return [];
  }
  const resolved = await Promise.all(
    roots.map((root) => {
      const trimmed = root.trim();
      if (!trimmed) return Promise.resolve(undefined);
      const cached = cache?.canonicalRootByPath.get(trimmed);
      if (cached) {
        return cached;
      }
      const safety = checkHostFilePathSafety(trimmed, {
        approvedRoots: [trimmed],
        allowProfileAssetSubdirectories: true,
      });
      if (!safety.ok) {
        const denied = Promise.resolve(undefined);
        cache?.canonicalRootByPath.set(trimmed, denied);
        return denied;
      }
      const pending = realpath(trimmed).catch(() => undefined);
      cache?.canonicalRootByPath.set(trimmed, pending);
      return pending;
    }),
  );
  return resolved.filter((root): root is string => root !== undefined);
}

async function isAllowedTranscriptImagePath(
  resolvedPath: string,
  options?: TranscriptImageProtocolOptions,
  canonicalPwragentRoots?: readonly string[],
  canonicalApprovedRoots?: readonly string[],
  rootCache?: TranscriptImageRootCache,
): Promise<boolean> {
  if (
    isAllowedPwrAgentProfileImagePath(resolvedPath, {
      env: options?.env,
      homeDir: options?.homeDir,
      canonicalPwragentRoots,
    })
  ) {
    return true;
  }

  const approvedCanonical = canonicalApprovedRoots
    ?? await resolveCanonicalSafeRoots(options?.additionalAllowedRoots, rootCache);
  for (const resolvedRoot of approvedCanonical) {
    if (isPathInsideRoot(resolvedPath, resolvedRoot)) {
      return true;
    }
  }

  const codexRoots = await getCachedCanonicalCodexRoots(options, rootCache);
  for (const resolvedRoot of codexRoots) {
    if (isPathInsideRoot(resolvedPath, resolvedRoot)) {
      return true;
    }
  }

  return false;
}

function collectTranscriptImageRoots(options?: TranscriptImageProtocolOptions): string[] {
  const env = options?.env ?? process.env;
  const homeDir = options?.homeDir ?? os.homedir();
  const roots = new Set<string>();

  // Built-in PwrAgent roots are scoped to designated profile asset/image
  // subdirectories by `isAllowedPwrAgentProfileImagePath`, never the broad
  // `profiles/` tree. `additionalAllowedRoots` are canonicalized safely in
  // `resolveCanonicalSafeRoots`.
  roots.add(resolveDefaultCodexHome({ env, homeDir }));
  roots.add(resolveDefaultCodexHome({ env: {}, homeDir }));

  return [...roots];
}

function isPathInsideRoot(targetPath: string, rootPath: string): boolean {
  const relativePath = path.relative(rootPath, targetPath);
  return (
    relativePath === ""
    || (relativePath !== ".."
      && !relativePath.startsWith(`..${path.sep}`)
      && !path.isAbsolute(relativePath))
  );
}

function mimeTypeForImagePath(filePath: string): string | undefined {
  return IMAGE_MIME_TYPES.get(path.extname(filePath).toLowerCase());
}

export function parseSupportedImageDataUrl(
  url: string,
): MaterializedTranscriptImage | undefined {
  const match = /^data:(image\/[a-z0-9.+-]+);base64,([a-z0-9+/=\s]+)$/iu.exec(
    url,
  );
  if (!match) {
    return undefined;
  }

  const mimeType = match[1]?.toLowerCase();
  const extension = mimeType ? DATA_IMAGE_EXTENSIONS.get(mimeType) : undefined;
  const payload = (match[2] ?? "").replace(/\s+/gu, "");
  if (!mimeType || !extension || !/^[a-z0-9+/]+={0,2}$/iu.test(payload) || payload.length % 4 === 1) {
    return undefined;
  }

  const buffer = Buffer.from(payload, "base64");
  if (buffer.byteLength === 0) {
    return undefined;
  }

  return {
    buffer,
    extension,
    mimeType,
    sha256: createHash("sha256").update(buffer).digest("hex"),
  };
}

function encodePathSegment(value: string): string {
  return encodeURIComponent(value);
}
