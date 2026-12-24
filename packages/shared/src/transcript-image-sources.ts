import type { AppServerThreadImagePart } from "./contracts/normalized-app-server";
import { formatToolIdentifier } from "./tool-activity";

// This package compiles without DOM or Node types. Every runtime it ships to
// (Electron main, renderer, Node tests) has the WHATWG URL global.
type ParsedUrl = {
  href: string;
  protocol: string;
  host: string;
  hostname: string;
  origin: string;
  pathname: string;
  search: string;
  username: string;
  password: string;
};
declare const URL: new (input: string) => ParsedUrl;
const NATIVE_URL_CTOR = typeof URL === "function" ? URL : undefined;

function parseWhatwgUrl(input: string): ParsedUrl {
  const Ctor = typeof URL === "function" ? URL : NATIVE_URL_CTOR;
  if (!Ctor) {
    throw new TypeError("URL constructor unavailable");
  }
  return new Ctor(input);
}

/** Custom Electron protocol scheme for owner- and federation-served transcript images. */
export const TRANSCRIPT_IMAGE_PROTOCOL_SCHEME = "pwragent-image";

export type ParsedLocalTranscriptImageUrl = {
  kind: "local-file";
  /** Decoded single path segment (for main-process file reads, `fileUrl` must also be defined). */
  source: string;
  /** Set only when `source` is a `file://` URL. */
  fileUrl?: string;
  rawUrl: string;
};

export type ParsedFederatedTranscriptImageUrl = {
  kind: "federated";
  instanceId: string;
  /** Decoded second segment targeting the owner's image. */
  ownerImageUrl: string;
  /** Present only when `ownerImageUrl` itself parses as a valid `pwragent-image://file/...` URL. */
  ownerImage?: ParsedLocalTranscriptImageUrl;
  /** Set when the URL asks the owner for a copy scaled to the inline frame. */
  preview?: true;
  rawUrl: string;
};

export type ParsedTranscriptImageUrl =
  | ParsedLocalTranscriptImageUrl
  | ParsedFederatedTranscriptImageUrl
  | {
      /** Any `pwragent-image:` URL that fails strict `local-file` or `federated` validation. */
      kind: "malformed-protocol";
      rawUrl: string;
    }
  | {
      /** Any `file:` URL (including uppercase or whitespace/tab-obfuscated WHATWG variants). */
      kind: "file";
      rawUrl: string;
    }
  | {
      kind: "inline-data";
      mimeType: string;
      rawUrl: string;
    }
  | {
      kind: "remote-http";
      protocol: "http:" | "https:";
      rawUrl: string;
    }
  | {
      kind: "blob";
      rawUrl: string;
    }
  | {
      kind: "other";
      rawUrl: string;
    };

/** Exhaustiveness helper for discriminated-union `switch` statements. */
export function assertNever(value: never, context?: string): never {
  throw new Error(
    context
      ? `Unhandled variant in ${context}: ${String(value)}`
      : `Unhandled variant: ${String(value)}`,
  );
}

const TRANSCRIPT_IMAGE_PROTOCOL_PREFIX = `${TRANSCRIPT_IMAGE_PROTOCOL_SCHEME}:`;
const TRANSCRIPT_IMAGE_PREVIEW_QUERY = "?preview=1";
const MAX_INSPECTED_SCHEME_LENGTH = 32;
const MAX_DATA_MIME_TYPE_LENGTH = 128;

type WhatwgSchemeInspection = {
  /** Lowercased scheme including trailing `:`, e.g. `"pwragent-image:"`, or `undefined`. */
  scheme: string | undefined;
  /** Index in `rawUrl` immediately after the scheme's `:` delimiter. */
  afterColonIndex: number;
  /** True when leading C0/space or embedded ASCII tab/CR/LF appeared before or within the scheme. */
  hadPrefixObfuscation: boolean;
};

/**
 * Inspects a URL's scheme using WHATWG URL preprocessing rules: strips leading
 * C0 controls and space (`<= 0x20`) and ignores embedded ASCII tab/LF/CR
 * (`\t`, `\n`, `\r`), while stopping at the first `:` so multi-MB `data:` URLs
 * only scan a handful of characters and never invoke `new URL()`.
 */
function inspectWhatwgScheme(rawUrl: string): WhatwgSchemeInspection {
  let index = 0;
  const len = rawUrl.length;
  let hadPrefixObfuscation = false;

  while (index < len && rawUrl.charCodeAt(index) <= 0x20) {
    hadPrefixObfuscation = true;
    index += 1;
  }

  let scheme = "";
  while (index < len) {
    const code = rawUrl.charCodeAt(index);
    if (code === 0x09 || code === 0x0a || code === 0x0d) {
      hadPrefixObfuscation = true;
      index += 1;
      continue;
    }
    if (code === 0x3a) {
      return scheme.length > 0
        ? { scheme: `${scheme}:`, afterColonIndex: index + 1, hadPrefixObfuscation }
        : { scheme: undefined, afterColonIndex: index + 1, hadPrefixObfuscation };
    }
    const isAlpha = (code >= 0x41 && code <= 0x5a) || (code >= 0x61 && code <= 0x7a);
    const isDigit = code >= 0x30 && code <= 0x39;
    const isSchemePunct = code === 0x2b || code === 0x2d || code === 0x2e;
    if (scheme.length === 0 ? !isAlpha : !(isAlpha || isDigit || isSchemePunct)) {
      return { scheme: undefined, afterColonIndex: index, hadPrefixObfuscation };
    }
    if (scheme.length >= MAX_INSPECTED_SCHEME_LENGTH) {
      return { scheme: undefined, afterColonIndex: index, hadPrefixObfuscation };
    }
    scheme += code >= 0x41 && code <= 0x5a
      ? String.fromCharCode(code + 32)
      : rawUrl[index]!;
    index += 1;
  }

  return { scheme: undefined, afterColonIndex: index, hadPrefixObfuscation };
}

function hasUrlControlObfuscation(rawUrl: string): boolean {
  if (rawUrl.length === 0) {
    return false;
  }
  if (rawUrl.charCodeAt(0) <= 0x20 || rawUrl.charCodeAt(rawUrl.length - 1) <= 0x20) {
    return true;
  }
  for (let index = 0; index < rawUrl.length; index += 1) {
    const code = rawUrl.charCodeAt(index);
    if (code === 0x09 || code === 0x0a || code === 0x0d) {
      return true;
    }
  }
  return false;
}

function extractDataUrlMimeType(rawUrl: string, afterColonIndex: number): string {
  let mime = "";
  for (
    let index = afterColonIndex;
    index < rawUrl.length && mime.length < MAX_DATA_MIME_TYPE_LENGTH;
    index += 1
  ) {
    const code = rawUrl.charCodeAt(index);
    if (code === 0x09 || code === 0x0a || code === 0x0d) {
      continue;
    }
    if (code === 0x3b /* ';' */ || code === 0x2c /* ',' */) {
      break;
    }
    mime += code >= 0x41 && code <= 0x5a
      ? String.fromCharCode(code + 32)
      : rawUrl[index]!;
  }
  return mime.trim();
}

function parseLocalTranscriptImageUrl(
  rawUrl: string,
): ParsedLocalTranscriptImageUrl | undefined {
  if (hasUrlControlObfuscation(rawUrl)) {
    return undefined;
  }
  if (rawUrl.slice(0, TRANSCRIPT_IMAGE_PROTOCOL_PREFIX.length).toLowerCase() !== TRANSCRIPT_IMAGE_PROTOCOL_PREFIX) {
    return undefined;
  }
  let parsed: ParsedUrl;
  try {
    parsed = parseWhatwgUrl(rawUrl);
  } catch {
    return undefined;
  }
  if (
    parsed.protocol !== TRANSCRIPT_IMAGE_PROTOCOL_PREFIX
    || parsed.hostname !== "file"
    || parsed.username
    || parsed.password
  ) {
    return undefined;
  }
  const segments = parsed.pathname.replace(/^\//, "").split("/");
  if (segments.length !== 1 || !segments[0]) {
    return undefined;
  }
  let source: string;
  try {
    source = decodeURIComponent(segments[0]);
  } catch {
    return undefined;
  }
  if (!source) {
    return undefined;
  }
  return {
    kind: "local-file",
    source,
    ...(source.startsWith("file://") ? { fileUrl: source } : {}),
    rawUrl,
  };
}

/**
 * Canonical discriminated-union parser for transcript image URLs shared across
 * main process, federation, and renderer. Prefer switching exhaustively over
 * `parsed.kind` with `assertNever` instead of ad-hoc `startsWith("pwragent-image://...")`.
 */
export function parseTranscriptImageUrl(rawUrl: string): ParsedTranscriptImageUrl {
  const { scheme, afterColonIndex, hadPrefixObfuscation } = inspectWhatwgScheme(rawUrl);
  if (scheme === "data:") {
    return {
      kind: "inline-data",
      mimeType: extractDataUrlMimeType(rawUrl, afterColonIndex),
      rawUrl,
    };
  }
  if (scheme === "blob:") {
    return { kind: "blob", rawUrl };
  }
  if (scheme === "file:") {
    return { kind: "file", rawUrl };
  }
  if (scheme === TRANSCRIPT_IMAGE_PROTOCOL_PREFIX) {
    if (hadPrefixObfuscation || hasUrlControlObfuscation(rawUrl)) {
      return { kind: "malformed-protocol", rawUrl };
    }
    const local = parseLocalTranscriptImageUrl(rawUrl);
    if (local) {
      return local;
    }
    let parsed: ParsedUrl;
    try {
      parsed = parseWhatwgUrl(rawUrl);
    } catch {
      return { kind: "malformed-protocol", rawUrl };
    }
    if (
      parsed.protocol !== TRANSCRIPT_IMAGE_PROTOCOL_PREFIX
      || parsed.hostname !== "federation"
      || parsed.username
      || parsed.password
    ) {
      return { kind: "malformed-protocol", rawUrl };
    }
    const segments = parsed.pathname.replace(/^\//, "").split("/");
    if (segments.length !== 2 || !segments[0] || !segments[1]) {
      return { kind: "malformed-protocol", rawUrl };
    }
    try {
      const instanceId = decodeURIComponent(segments[0]);
      const ownerImageUrl = decodeURIComponent(segments[1]);
      if (!instanceId || !ownerImageUrl) {
        return { kind: "malformed-protocol", rawUrl };
      }
      const ownerImage = parseLocalTranscriptImageUrl(ownerImageUrl);
      return {
        kind: "federated",
        instanceId,
        ownerImageUrl,
        ...(ownerImage ? { ownerImage } : {}),
        ...(parsed.search === TRANSCRIPT_IMAGE_PREVIEW_QUERY ? { preview: true } : {}),
        rawUrl,
      };
    } catch {
      return { kind: "malformed-protocol", rawUrl };
    }
  }
  if (scheme === "http:" || scheme === "https:") {
    try {
      const parsed = parseWhatwgUrl(rawUrl);
      if (parsed.protocol === "http:" || parsed.protocol === "https:") {
        return { kind: "remote-http", protocol: parsed.protocol, rawUrl };
      }
    } catch {
      return { kind: "other", rawUrl };
    }
  }
  return { kind: "other", rawUrl };
}

/**
 * The URL an inline frame loads for an image. A peer's image asks its owner
 * for a scaled copy, so showing a transcript does not transfer every original;
 * every other URL is returned unchanged. Opening or copying the image uses the
 * original URL.
 */
export function transcriptImagePreviewUrl(rawUrl: string): string {
  const parsed = parseTranscriptImageUrl(rawUrl);
  return parsed.kind === "federated" && parsed.ownerImage && !/[?#]/u.test(rawUrl)
    ? `${rawUrl}${TRANSCRIPT_IMAGE_PREVIEW_QUERY}`
    : rawUrl;
}

/** The original behind a preview URL, or undefined for any other URL. */
export function transcriptImagePreviewOriginalUrl(rawUrl: string): string | undefined {
  const parsed = parseTranscriptImageUrl(rawUrl);
  return parsed.kind === "federated" && parsed.preview
    ? rawUrl.slice(0, rawUrl.indexOf("?"))
    : undefined;
}

/**
 * Unwraps a `pwragent-image://file/...` or `pwragent-image://federation/...`
 * URL to its underlying source URL/label for display or extension inspection.
 * Returns `undefined` when the input is not a valid local or federated protocol URL.
 */
export function unwrapTranscriptImageProtocolSourceUrl(
  rawUrl: string,
): string | undefined {
  const parsed = parseTranscriptImageUrl(rawUrl);
  switch (parsed.kind) {
    case "local-file":
      return parsed.source;
    case "federated":
      return parsed.ownerImage ? parsed.ownerImage.source : parsed.ownerImageUrl;
    case "malformed-protocol":
    case "file":
    case "inline-data":
    case "remote-http":
    case "blob":
    case "other":
      return undefined;
    default:
      return assertNever(parsed, "unwrapTranscriptImageProtocolSourceUrl");
  }
}

/** The largest transcript image PwrAgent copies, decoded. */
export const MAX_TRANSCRIPT_IMAGE_BYTES = 64 * 1024 * 1024;
/** Maximum base64 payload accepted for inline MCP tool result images (16 MiB decoded). */
export const MAX_MCP_RESOURCE_IMAGE_BASE64_CHARS = Math.ceil((16 * 1024 * 1024) / 3) * 4;
export const MCP_RESOURCE_IMAGE_MIME_TYPES = new Set([
  "image/avif",
  "image/bmp",
  "image/gif",
  "image/jpeg",
  "image/jpg",
  "image/png",
  "image/webp",
]);
export const BASE64_IMAGE_BLOB_PATTERN = /^[A-Za-z0-9+/]+={0,2}$/;

const PWRSNAP_RESOURCE_SCHEME = "pwrsnap:";
const MAX_PWRSNAP_RESOURCE_URI_LENGTH = 2048;
const LEGACY_PWRSNAP_MEDIA_ORIGIN = "http://127.0.0.1:51729";
const PWRSNAP_IMAGE_UNAVAILABLE = "PwrSnap image unavailable.";

function asImageSourceRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

function readRawNonEmptyStringField(
  record: Record<string, unknown> | undefined,
  keys: readonly string[],
): string | undefined {
  if (!record) return undefined;
  for (const key of keys) {
    const value = record[key];
    if (typeof value === "string" && value.trim()) {
      return value;
    }
  }
  return undefined;
}

function readTrimmedStringField(
  record: Record<string, unknown> | undefined,
  keys: readonly string[],
): string | undefined {
  if (!record) return undefined;
  for (const key of keys) {
    const value = record[key];
    if (typeof value === "string" && value.trim()) {
      return value.trim();
    }
  }
  return undefined;
}

function dedupeToolImageParts(
  parts: readonly AppServerThreadImagePart[],
): AppServerThreadImagePart[] {
  const seen = new Set<string>();
  const deduped: AppServerThreadImagePart[] = [];
  for (const part of parts) {
    if (seen.has(part.url)) continue;
    seen.add(part.url);
    deduped.push(part);
  }
  return deduped;
}

function normalizeProtocolItemType(value: string | undefined): string | undefined {
  return value ? value.replace(/[-_\s]/g, "").toLowerCase() : undefined;
}

const RASTER_DATA_IMAGE_URL_PATTERN = /^data:(image\/[a-z0-9.+-]+);base64,(.+)$/iu;

function hasAsciiControlChar(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code <= 0x1f || code === 0x7f) {
      return true;
    }
  }
  return false;
}

/**
 * Validates and builds a canonical raster `data:image/...;base64,...` URL from
 * separate MIME type and base64 fields. Rejects non-raster MIME types (such as
 * `image/svg+xml`), invalid base64, and payloads exceeding the size budget.
 */
export function buildValidatedBase64ImageDataUrl(
  mimeType: string | undefined,
  rawData: string | undefined,
): string | undefined {
  const normalizedMime = mimeType?.trim().toLowerCase();
  if (!normalizedMime || !MCP_RESOURCE_IMAGE_MIME_TYPES.has(normalizedMime) || typeof rawData !== "string") {
    return undefined;
  }
  const data = rawData.replace(/\s+/gu, "");
  if (
    !data
    || data.length > MAX_MCP_RESOURCE_IMAGE_BASE64_CHARS
    || data.length % 4 === 1
    || !BASE64_IMAGE_BLOB_PATTERN.test(data)
  ) {
    return undefined;
  }
  return `data:${normalizedMime};base64,${data}`;
}

/**
 * True when `url` is a clean raster `data:image/...;base64,...` URL with a
 * supported raster MIME type, valid base64 body, and bounded size.
 */
export function isSafeRasterImageDataUrl(url: string): boolean {
  const match = RASTER_DATA_IMAGE_URL_PATTERN.exec(url);
  if (!match) {
    return false;
  }
  const [, mimeType, data] = match;
  if (!mimeType || !data || !MCP_RESOURCE_IMAGE_MIME_TYPES.has(mimeType.toLowerCase())) {
    return false;
  }
  return (
    data.length <= MAX_MCP_RESOURCE_IMAGE_BASE64_CHARS
    && data.length % 4 !== 1
    && BASE64_IMAGE_BLOB_PATTERN.test(data)
  );
}

export type SafeToolImageUrlOptions = {
  /** Allow `file://` URLs and POSIX absolute paths (main-process materialization only). */
  allowFile?: boolean;
  /** With allowFile, also accept drive-qualified paths on Windows owners. */
  allowWindowsDrivePaths?: boolean;
  /** Allow `http://` in addition to `https://`. Defaults to `true`. */
  allowInsecureHttp?: boolean;
  /**
   * Allow already-materialized `pwragent-image://` URLs:
   * - `"local-only"`: only `pwragent-image://file/...` (owner-local retention)
   * - `"all"`: both `pwragent-image://file/...` and `pwragent-image://federation/...`
   *   (renderer fallback after federated ingress sanitization)
   */
  allowProtocol?: "local-only" | "all";
  /** Allow `pwrsnap://` and legacy PwrSnap capture URLs. */
  allowPwrSnap?: boolean;
};

/**
 * Canonical tool-image URL validator routed through `parseTranscriptImageUrl`.
 * Enforces WHATWG control-obfuscation rejection, raster-only `data:` MIME
 * validation, and explicit scheme allowlisting via exhaustive `switch`.
 */
export function normalizeSafeToolImageUrl(
  value: string | undefined,
  options: SafeToolImageUrlOptions = {},
): string | undefined {
  if (typeof value !== "string") {
    return undefined;
  }
  if (hasUrlControlObfuscation(value) || hasAsciiControlChar(value)) {
    return undefined;
  }
  const trimmed = value.trim();
  if (!trimmed) {
    return undefined;
  }
  if (options.allowFile && trimmed.startsWith("/")) {
    return `file://${trimmed}`;
  }
  if (options.allowFile && options.allowWindowsDrivePaths && /^[A-Za-z]:[\\/]/.test(trimmed)) {
    // Drive-qualified paths have no URL authority. Escape filename characters
    // before the main process decodes the URL and applies host path checks.
    try {
      const encoded = encodeURI(trimmed.replaceAll("\\", "/"))
        .replaceAll("#", "%23")
        .replaceAll("?", "%3F");
      return parseWhatwgUrl(`file:///${encoded}`).href;
    } catch {
      return undefined;
    }
  }
  if (options.allowPwrSnap && (isPwrSnapResourceUri(trimmed) || isLegacyPwrSnapMediaUrl(trimmed))) {
    return trimmed;
  }
  const parsed = parseTranscriptImageUrl(trimmed);
  switch (parsed.kind) {
    case "inline-data":
      return isSafeRasterImageDataUrl(trimmed) ? trimmed : undefined;
    case "remote-http":
      if (options.allowInsecureHttp === false && parsed.protocol !== "https:") {
        return undefined;
      }
      return trimmed;
    case "local-file":
      return options.allowProtocol ? trimmed : undefined;
    case "federated":
      return options.allowProtocol === "all" && parsed.ownerImage ? trimmed : undefined;
    case "file": {
      if (!options.allowFile || !trimmed.toLowerCase().startsWith("file://")) {
        return undefined;
      }
      try {
        const parsedFileUrl = parseWhatwgUrl(trimmed);
        return parsedFileUrl.protocol === "file:" ? parsedFileUrl.href : undefined;
      } catch {
        return undefined;
      }
    }
    case "blob":
    case "malformed-protocol":
    case "other":
      return undefined;
    default:
      return assertNever(parsed, "normalizeSafeToolImageUrl");
  }
}

/**
 * Normalizes renderable `dynamicToolCall` `inputImage` URLs for main-process
 * materialization and hydrated replay (accepts `http://`, `https://`,
 * `file://`, safe raster `data:image/`, `pwragent-image://`, `pwrsnap://`,
 * POSIX absolute paths, and drive-qualified paths on Windows owners).
 */
export function normalizeRenderableDynamicToolImageUrl(
  value: string | undefined,
  allowWindowsDrivePaths = false,
): string | undefined {
  return normalizeSafeToolImageUrl(value, {
    allowFile: true,
    allowWindowsDrivePaths,
    allowProtocol: "local-only",
    allowPwrSnap: true,
  });
}

/**
 * Renderer-safe fallback URL filter for unmaterialized live `dynamicToolCall`
 * `inputImage` blocks (accepts safe raster `data:image/`, `http(s)://`, and
 * `pwragent-image://`, never raw `file://` or `image/svg+xml`).
 */
export function normalizeLiveFallbackDynamicToolImageUrl(
  value: string | undefined,
): string | undefined {
  return normalizeSafeToolImageUrl(value, {
    allowProtocol: "all",
  });
}

/**
 * Extracts validated `AppServerThreadImagePart` entries from a live tool item's
 * `images` array (used by ACP and Claude `commandExecution` live items).
 */
export function readLiveToolImageParts(value: unknown): AppServerThreadImagePart[] {
  if (!Array.isArray(value)) {
    return [];
  }
  const images: AppServerThreadImagePart[] = [];
  for (const candidate of value) {
    const part = asImageSourceRecord(candidate);
    if (!part || part.type !== "image" || typeof part.url !== "string") {
      continue;
    }
    const url = normalizeSafeToolImageUrl(part.url, {
      allowProtocol: "all",
      allowPwrSnap: true,
    });
    if (!url) {
      continue;
    }
    const alt = typeof part.alt === "string" && part.alt ? part.alt : undefined;
    const sourceUrl = typeof part.sourceUrl === "string" && part.sourceUrl ? part.sourceUrl : undefined;
    const width = typeof part.width === "number" && Number.isFinite(part.width) && part.width > 0
      ? part.width
      : undefined;
    const height = typeof part.height === "number" && Number.isFinite(part.height) && part.height > 0
      ? part.height
      : undefined;
    const unavailableReason =
      typeof part.unavailableReason === "string" && part.unavailableReason
        ? part.unavailableReason
        : undefined;
    images.push({
      type: "image",
      url,
      ...(alt ? { alt } : {}),
      ...(sourceUrl ? { sourceUrl } : {}),
      ...(width !== undefined ? { width } : {}),
      ...(height !== undefined ? { height } : {}),
      ...(unavailableReason ? { unavailableReason } : {}),
    });
  }
  return dedupeToolImageParts(images);
}

function buildMcpContentImagePart(
  block: Record<string, unknown> | undefined,
  identifier: string,
): AppServerThreadImagePart | undefined {
  const type = normalizeProtocolItemType(readTrimmedStringField(block, ["type"]));
  if (type !== "image") {
    return undefined;
  }
  const url = buildValidatedBase64ImageDataUrl(
    readTrimmedStringField(block, ["mimeType", "mime_type"]),
    typeof block?.data === "string" ? block.data : undefined,
  );
  if (!url) {
    return undefined;
  }
  return {
    type: "image",
    url,
    alt: `${identifier} result`,
  };
}

/**
 * Extracts validated inline base64 images from an MCP tool call result,
 * accepting both direct `type: "image"` content blocks and a single-level
 * JSON-stringified `CallToolResult` text wrapper.
 */
export function extractMcpToolResultContentImageParts(
  item: Record<string, unknown>,
  toolName?: string,
): AppServerThreadImagePart[] {
  const result = asImageSourceRecord(item.result);
  const content = Array.isArray(result?.content) ? result.content : [];
  const resolvedToolName =
    toolName?.trim()
    || readTrimmedStringField(item, ["tool", "toolName", "tool_name"])
    || "Tool";
  const identifier = formatToolIdentifier(
    readTrimmedStringField(item, ["server", "serverName", "server_name"]),
    resolvedToolName,
  );
  return dedupeToolImageParts(content.flatMap((value): AppServerThreadImagePart[] => {
    const contentRecord = asImageSourceRecord(value);
    const directImagePart = buildMcpContentImagePart(contentRecord, identifier);
    const rawText = typeof value === "string"
      ? value.trim()
      : readTrimmedStringField(contentRecord, ["text"]);
    let nestedImageParts: AppServerThreadImagePart[] = [];
    if (
      rawText
      && rawText.length <= MAX_MCP_RESOURCE_IMAGE_BASE64_CHARS + 16_384
      && rawText.startsWith("{")
      && rawText.includes("\"content\"")
    ) {
      try {
        const nestedResult = asImageSourceRecord(JSON.parse(rawText));
        const nestedContent = Array.isArray(nestedResult?.content) ? nestedResult.content : [];
        nestedImageParts = nestedContent.flatMap((nestedValue) => {
          const imagePart = buildMcpContentImagePart(asImageSourceRecord(nestedValue), identifier);
          return imagePart ? [imagePart] : [];
        });
      } catch {
        // Ignore non-JSON text blocks.
      }
    }
    return [
      ...(directImagePart ? [directImagePart] : []),
      ...nestedImageParts,
    ];
  }));
}

/**
 * Extracts image parts from a Codex `dynamicToolCall` item (PwrSnap resource
 * links plus `contentItems` `inputImage` blocks).
 */
export function extractDynamicToolCallImageParts(
  item: Record<string, unknown>,
  toolName?: string,
  options?: { normalizeImageUrl?: (value: string) => string | undefined },
): AppServerThreadImagePart[] {
  const resolvedToolName =
    toolName?.trim()
    || readTrimmedStringField(item, ["tool", "toolName", "tool_name"])
    || "Tool";
  const contentItems = Array.isArray(item.contentItems)
    ? item.contentItems
    : Array.isArray(item.content_items)
      ? item.content_items
      : [];
  const normalizeUrl = options?.normalizeImageUrl ?? ((value: string) => {
    const normalized = normalizeSafeToolImageUrl(value, { allowInsecureHttp: false });
    return normalized && normalized.toLowerCase().startsWith("data:")
      ? normalized
      : undefined;
  });
  return dedupeToolImageParts([
    ...pwrSnapToolImageParts(item),
    ...contentItems.flatMap((value): AppServerThreadImagePart[] => {
      const contentItem = asImageSourceRecord(value);
      if (normalizeProtocolItemType(readTrimmedStringField(contentItem, ["type"])) !== "inputimage") {
        return [];
      }
      const rawUrl = readRawNonEmptyStringField(contentItem, ["imageUrl", "image_url"]);
      const url = rawUrl ? normalizeUrl(rawUrl) : undefined;
      const alt = readTrimmedStringField(contentItem, ["alt"]) ?? `${resolvedToolName} result`;
      return url ? [{ type: "image", url, alt }] : [];
    }),
  ]);
}

/**
 * Canonical tool-result image extractor shared across hydrated `readThread`,
 * live main-process materialization, and live renderer activity projections so
 * `mcpToolCall` and `dynamicToolCall` produce identical image parts live and on reload.
 */
export function codexToolResultImageParts(
  item: Record<string, unknown>,
  options?: {
    toolName?: string;
    normalizeDynamicImageUrl?: (value: string) => string | undefined;
  },
): AppServerThreadImagePart[] {
  const itemType = normalizeProtocolItemType(readTrimmedStringField(item, ["type"]));
  if (itemType === "mcptoolcall") {
    return dedupeToolImageParts([
      ...extractMcpToolResultContentImageParts(item, options?.toolName),
      ...pwrSnapResourceLinkImageParts(item.result),
    ]);
  }
  if (itemType === "dynamictoolcall") {
    return extractDynamicToolCallImageParts(item, options?.toolName, {
      normalizeImageUrl: options?.normalizeDynamicImageUrl,
    });
  }
  return [];
}

/**
 * Presentation hints from an MCP result, never authority to read a resource.
 * Code Mode can print a CallToolResult as one JSON text block; the gateway's
 * text result instead wraps it in { source, result }. Accept those two known
 * shapes at one level only. Do not scan arbitrary prose or recurse through
 * model-authored objects. The owner still requires the originating live grant.
 */
export function pwrSnapResourceLinkImageParts(result: unknown): AppServerThreadImagePart[] {
  const record = (value: unknown): Record<string, unknown> | undefined =>
    value !== null && typeof value === "object" && !Array.isArray(value)
      ? value as Record<string, unknown> : undefined;
  const content = record(result)?.content;
  if (!Array.isArray(content)) return [];
  const parts = new Map<string, AppServerThreadImagePart>();
  const readLink = (value: unknown): void => {
    const block = record(value);
    if (block?.type !== "resource_link" || typeof block.uri !== "string"
      || typeof block.mimeType !== "string" || !block.mimeType.toLowerCase().startsWith("image/")
      || !(isPwrSnapResourceUri(block.uri) || isLegacyPwrSnapMediaUrl(block.uri))) return;
    const alt = typeof block.name === "string" ? block.name
      : typeof block.title === "string" ? block.title : undefined;
    if (!parts.has(block.uri)) parts.set(block.uri, { type: "image", url: block.uri, ...(alt ? { alt } : {}) });
  };
  for (const value of content) {
    readLink(value);
    const block = record(value);
    if (
      block?.type !== "text"
      || typeof block.text !== "string"
      || block.text.length > 1024 * 1024
      || (!block.text.includes("pwrsnap:") && !block.text.includes("127.0.0.1:51729"))
    ) continue;
    let parsed: Record<string, unknown> | undefined;
    try { parsed = record(JSON.parse(block.text)); } catch { continue; }
    const source = record(parsed?.source);
    const nested = source?.connectionId === "pwrsnap" ? record(parsed?.result) : parsed;
    if (Array.isArray(nested?.content)) nested.content.forEach(readLink);
  }
  return [...parts.values()];
}

/** Native MCP and PwrAgent's actual dynamic call_mcp_tool text envelope. */
export function pwrSnapToolImageParts(item: Record<string, unknown>): AppServerThreadImagePart[] {
  const itemType = normalizeProtocolItemType(readTrimmedStringField(item, ["type"]));
  if (itemType === "mcptoolcall") return pwrSnapResourceLinkImageParts(item.result);
  if (itemType !== "dynamictoolcall") return [];
  const content = item.contentItems ?? item.content_items;
  if (!Array.isArray(content)) return [];
  return pwrSnapResourceLinkImageParts({ content: content.flatMap((value) => {
    if (!value || typeof value !== "object") return [];
    const block = value as Record<string, unknown>;
    return normalizeProtocolItemType(readTrimmedStringField(block, ["type"])) === "inputtext"
      ? [{ type: "text", text: block.text }]
      : [];
  }) });
}

/**
 * PwrSnap 1.3 returns media as canonical `pwrsnap://` MCP resource links.
 * Their bytes come only from `resources/read` on the live session that
 * returned them, so this check says only what a link claims to be. Whether
 * PwrAgent may read it is the MCP gateway's decision.
 */
export function isPwrSnapResourceUri(value: string): boolean {
  if (value.length > MAX_PWRSNAP_RESOURCE_URI_LENGTH) return false;
  let parsed: ParsedUrl;
  try {
    parsed = parseWhatwgUrl(value);
  } catch {
    return false;
  }
  return parsed.protocol === PWRSNAP_RESOURCE_SCHEME
    && Boolean(parsed.host)
    && !parsed.username
    && !parsed.password;
}

/**
 * PwrSnap before 1.3 served signed media from a fixed loopback port. That
 * listener no longer exists, so these URLs are never requested: transcripts
 * that hold one show the image as unavailable.
 */
export function isLegacyPwrSnapMediaUrl(value: string): boolean {
  // Data URLs have opaque origins, so their potentially large payloads cannot affect this check.
  if (value.startsWith("data:")) return false;

  let parsed: ParsedUrl;
  try {
    parsed = parseWhatwgUrl(value);
  } catch {
    return false;
  }
  return parsed.origin === LEGACY_PWRSNAP_MEDIA_ORIGIN && parsed.pathname === "/media";
}

/**
 * Why an image part must not be loaded, if it must not. The owner sets a
 * reason when it could not obtain the bytes. A PwrSnap link that reaches a
 * renderer without one, such as from an older federation peer, is never
 * loadable there either: only the owner's MCP session can read it, and the
 * loopback listener is gone.
 */
export function transcriptImageUnavailableReason(
  image: Pick<AppServerThreadImagePart, "url" | "unavailableReason">,
): string | undefined {
  if (image.unavailableReason) return image.unavailableReason;
  return isPwrSnapResourceUri(image.url) || isLegacyPwrSnapMediaUrl(image.url)
    ? PWRSNAP_IMAGE_UNAVAILABLE
    : undefined;
}
