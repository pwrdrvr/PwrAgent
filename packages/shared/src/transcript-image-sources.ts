import type { AppServerThreadImagePart } from "./contracts/normalized-app-server";

// This package compiles without DOM or Node types. Every runtime it ships to
// (Electron main, renderer, Node tests) has the WHATWG URL global.
type ParsedUrl = {
  protocol: string;
  host: string;
  hostname: string;
  origin: string;
  pathname: string;
  username: string;
  password: string;
};
declare const URL: new (input: string) => ParsedUrl;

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
    parsed = new URL(rawUrl);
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
      parsed = new URL(rawUrl);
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
        rawUrl,
      };
    } catch {
      return { kind: "malformed-protocol", rawUrl };
    }
  }
  if (scheme === "http:" || scheme === "https:") {
    try {
      const parsed = new URL(rawUrl);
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

const PWRSNAP_RESOURCE_SCHEME = "pwrsnap:";
const MAX_PWRSNAP_RESOURCE_URI_LENGTH = 2048;
const LEGACY_PWRSNAP_MEDIA_ORIGIN = "http://127.0.0.1:51729";
const PWRSNAP_IMAGE_UNAVAILABLE = "PwrSnap image unavailable.";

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
  if (item.type === "mcpToolCall") return pwrSnapResourceLinkImageParts(item.result);
  if (item.type !== "dynamicToolCall") return [];
  const content = item.contentItems ?? item.content_items;
  if (!Array.isArray(content)) return [];
  return pwrSnapResourceLinkImageParts({ content: content.flatMap((value) => {
    if (!value || typeof value !== "object") return [];
    const block = value as Record<string, unknown>;
    return block.type === "inputText" ? [{ type: "text", text: block.text }] : [];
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
    parsed = new URL(value);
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
    parsed = new URL(value);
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
