import { isThreadUrl, PWRAGENT_URL_SCHEME } from "@pwragent/shared/contracts/thread-link";
import { isLoopbackHost } from "../../lib/loopback-host";

/**
 * The schemes a transcript link may carry after markdown parsing. Main's
 * `shell.openExternal` allowlist makes the final decision; the renderer checks
 * first only so it never offers a link that main would refuse.
 */
export function isSafeMarkdownUrl(url: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }

  if (
    parsed.protocol === "https:" ||
    parsed.protocol === "mailto:" ||
    parsed.protocol === "file:"
  ) {
    return true;
  }

  // PwrAgent's own scheme is resolved in-app and never handed to the OS — it
  // is deliberately absent from the main process' `shell.openExternal`
  // allowlist. Navigation-only by contract; see `contracts/thread-link.ts`.
  if (parsed.protocol === PWRAGENT_URL_SCHEME) {
    return true;
  }

  return parsed.protocol === "http:" && isLoopbackHost(parsed.hostname);
}

// Placeholders and elisions mark an example, not an address: `{owner}`,
// `<host>`, `https://github.com/.../pull/1`, `https://linear.app/org/...`.
// Braces and angle brackets are not valid unencoded in a URL, so a real one
// never carries them. Three dots elide only as a whole segment or at the end:
// GitHub's `compare/v1.0...v2.0` uses them as syntax.
const URL_TEMPLATE_MARKER = /[{}<>\u2026]|\/\.{3}|\.{3}$/u;

/**
 * Models often wrap a URL in backticks, as in (`https://linear.app/...`).
 * Such a code span is an explicit link — it names its scheme — so it opens like one.
 * Returns the URL when the whole span is a single web or PwrAgent thread URL
 * the transcript may open, otherwise undefined.
 *
 * Deliberately narrower than markdown links: no `file:` (inline-code paths
 * resolve to file chips), no `mailto:`, and no bare domains. A bare domain is
 * text; only explicit links may open externally.
 */
export function inlineCodeLinkUrl(text: string): string | undefined {
  const candidate = text.trim();
  if (!candidate || /\s/u.test(candidate) || URL_TEMPLATE_MARKER.test(candidate)) {
    return undefined;
  }

  if (isThreadUrl(candidate)) {
    return candidate;
  }

  if (!/^https?:\/\//iu.test(candidate) || !isSafeMarkdownUrl(candidate)) {
    return undefined;
  }

  // `https://*.example.com` names a pattern, not a host.
  const { hostname } = new URL(candidate);
  return hostname && !hostname.includes("*") ? candidate : undefined;
}
