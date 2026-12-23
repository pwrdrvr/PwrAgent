import type { ServiceLinkDeclaration, ThreadService } from "@pwragent/shared/contracts/federation-services";

export type ServiceLink = Pick<ServiceLinkDeclaration, "protocol" | "host" | "port">;

/** Lowest port a service may declare; a link without a port means 80 or 443. */
export const SERVICE_MIN_PORT = 1024;

/** Older transcript pages the owner reads before it gives up on finding a link. */
const LINK_EVIDENCE_MAX_PAGES = 10;

const LOOPBACK_URL = /\bhttps?:\/\/(?:(?:[a-z0-9-]+\.)*localhost|127\.0\.0\.1|\[::1\]):(\d{1,5})(?!\d)/giu;

/** The endpoint an HTTP(S) loopback URL names, or undefined for any other URL. */
export function parseServiceLink(url: unknown): ServiceLink | undefined {
  if (typeof url !== "string" || url.length > 8192) return undefined;
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return undefined;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return undefined;
  const protocol = parsed.protocol === "https:" ? "https" : "http";
  const port = Number(parsed.port || (protocol === "https" ? 443 : 80));
  const { hostname } = parsed;
  if (hostname === "localhost" || hostname.endsWith(".localhost")) return { protocol, host: "localhost", port };
  if (hostname === "127.0.0.1") return { protocol, host: "127.0.0.1", port };
  if (hostname === "[::1]") return { protocol, host: "::1", port };
  return undefined;
}

/**
 * The declaration a link already has. The tunnel carries bytes, so the declared
 * protocol does not matter: the link says how the browser speaks to the port.
 */
export function serviceForLink(link: Omit<ServiceLink, "protocol">, services: readonly ThreadService[]): ThreadService | undefined {
  return services.find((service) => service.port === link.port
    && (link.host === "localhost" || service.address === link.host));
}

/** `url` moved to the forward's end on this machine; path, query and fragment stay. */
export function forwardedLinkUrl(url: string, localPort: number): string {
  const next = new URL(url);
  const moved = parseServiceLink(url)?.port !== localPort;
  // The forward listens on 127.0.0.1 only. `localhost` tries ::1 first, and only
  // the link's own port was checked for another server there.
  if (next.hostname === "[::1]" || (moved && next.hostname === "localhost")) next.hostname = "127.0.0.1";
  next.port = String(localPort);
  return next.toString();
}

/** Whether `text` spells out an HTTP(S) loopback URL on `port`. */
export function namesLoopbackPort(text: string, port: number): boolean {
  for (const match of text.matchAll(LOOPBACK_URL)) {
    if (Number(match[1]) === port) return true;
  }
  return false;
}

type TranscriptPage = {
  entries: ReadonlyArray<{ type: string; role?: string }>;
  pagination: { hasPreviousPage: boolean; previousCursor?: string };
};

/**
 * Whether the thread itself named `port`: in what its agent wrote or ran, or on
 * one of its terminals. User messages never count, because a peer can send one.
 */
export async function threadNamesLoopbackPort(port: number, sources: {
  readPage: (before?: string) => Promise<TranscriptPage>;
  readTerminals: () => Promise<string[]>;
}): Promise<boolean> {
  const terminals = await sources.readTerminals().catch(() => []);
  if (terminals.some((text) => namesLoopbackPort(text, port))) return true;
  let before: string | undefined;
  for (let page = 0; page < LINK_EVIDENCE_MAX_PAGES; page += 1) {
    const { entries, pagination } = await sources.readPage(before);
    if (entries.some((entry) => entry.role !== "user" && namesLoopbackPort(JSON.stringify(entry), port))) return true;
    if (!pagination.hasPreviousPage || !pagination.previousCursor || pagination.previousCursor === before) return false;
    before = pagination.previousCursor;
  }
  return false;
}
