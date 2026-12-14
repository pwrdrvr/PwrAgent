import { openExternalUrl } from "../../lib/open-external-url";

/**
 * Branded string representing a validated `http:` or `https:` external URL
 * produced exclusively by `parseSafeFactoryExternalUrl`.
 */
export type SafeFactoryExternalUrl = string & { readonly __brand: "SafeFactoryExternalUrl" };

const ASCII_CONTROL_CHARS = /[\u0000-\u001f\u007f]/u;
const EXPLICIT_HTTP_SCHEME_PREFIX = /^https?:\/\//i;

/**
 * Strictly validates an external tracker/CI URL for Factory surfaces.
 *
 * Fail-closed rules:
 * - Only explicit `http://` and `https://` URLs are permitted (rejects
 *   `javascript:`, `file:`, `data:`, `blob:`, `mailto:`, `ftp:`, `pwragent:`,
 *   `vbscript:`, scheme-without-slashes like `http:foo`, backslash-schemes like
 *   `https:\\evil.com`, relative paths, `//host`, and bare domains).
 * - Rejects empty/whitespace-only values and raw ASCII control characters
 *   (so `\t`, `\n`, `\r` cannot smuggle scheme or path artifacts past WHATWG `URL`).
 * - Rejects empty or wildcard hostnames (`*`) and credentialed URLs (`user:pass@host`).
 */
export function parseSafeFactoryExternalUrl(
  rawUrl: string | null | undefined,
): SafeFactoryExternalUrl | undefined {
  if (typeof rawUrl !== "string") return undefined;
  if (ASCII_CONTROL_CHARS.test(rawUrl)) return undefined;
  const trimmed = rawUrl.trim();
  if (!trimmed || !EXPLICIT_HTTP_SCHEME_PREFIX.test(trimmed)) return undefined;

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return undefined;
  }

  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    return undefined;
  }
  if (!parsed.hostname || parsed.hostname.includes("*")) {
    return undefined;
  }
  if (parsed.username.length > 0 || parsed.password.length > 0) {
    return undefined;
  }

  return parsed.href as SafeFactoryExternalUrl;
}

/**
 * Validates an external Factory URL with `parseSafeFactoryExternalUrl` and opens
 * it in the OS browser via `openExternalUrl`. Returns `false` and performs no
 * action when the URL fails validation.
 */
export function openSafeFactoryExternalUrl(rawUrl: string | null | undefined): boolean {
  const safeUrl = parseSafeFactoryExternalUrl(rawUrl);
  if (!safeUrl) return false;
  openExternalUrl(safeUrl);
  return true;
}

/**
 * Canonical human-readable tracker name for Factory issue origins and sources.
 */
export function factoryExternalTrackerName(origin: string | undefined): string | undefined {
  if (!origin) return undefined;
  switch (origin) {
    case "linear":
      return "Linear";
    case "jira":
    case "atlassian":
      return "Jira";
    case "github":
    case "github-ci":
      return "GitHub";
    default:
      return undefined;
  }
}

export interface FactoryIssueTrackerClassificationInput {
  key: string;
  source?: string;
  kind?: string;
  redMain?: unknown;
}

/**
 * Resolves the canonical human-readable tracker name for a delivery-loop issue,
 * matching Backlog intake and Dry-run plan classification when `source` or
 * `kind` is omitted.
 */
export function factoryIssueExternalTrackerName(
  issue: FactoryIssueTrackerClassificationInput | undefined,
): string | undefined {
  if (!issue) return undefined;
  if (issue.kind === "red_main" || issue.redMain) {
    return factoryExternalTrackerName("github-ci");
  }
  if (
    issue.source === "local_todo"
    || issue.source === "local_brief"
    || issue.kind === "todo"
    || issue.kind === "brief"
  ) {
    return undefined;
  }
  if (issue.source === "github" || /^#\d+$/.test(issue.key)) {
    return factoryExternalTrackerName("github");
  }
  if (issue.source === "atlassian") {
    return factoryExternalTrackerName("atlassian");
  }
  return factoryExternalTrackerName(issue.source ?? "linear");
}

/**
 * Builds an accessible label for a direct tracker link while strictly preserving
 * the visible label text as a contiguous whole-word subsequence (WCAG 2.5.3).
 */
export function buildFactoryTrackerLinkLabel(
  visibleLabel: string,
  trackerName?: string,
  statusDetail?: string,
): string {
  const cleanLabel = visibleLabel.trim();
  const cleanTracker = trackerName?.trim();
  const base = cleanTracker && !cleanLabel.toLowerCase().includes(cleanTracker.toLowerCase())
    ? `Open ${cleanLabel} in ${cleanTracker}`
    : `Open ${cleanLabel}`;
  const cleanDetail = statusDetail?.trim();
  return cleanDetail ? `${base} (${cleanDetail})` : base;
}

export interface BacklogRowActionInput {
  hasTodo: boolean;
  canPromote: boolean;
  canDismiss: boolean;
  hasSourceThread: boolean;
  /** Raw or pre-validated external URL. */
  externalUrl?: string | null;
  /** Optional pre-validated external URL (avoids re-parsing on repeated renders). */
  safeExternalUrl?: SafeFactoryExternalUrl;
}

export interface BacklogRowActionModel {
  /** Validated external URL rendered as a direct one-click link on the row origin badge. */
  directExternalUrl?: SafeFactoryExternalUrl;
  /** Actions inside the row's overflow (`...`) menu. */
  menuItems: {
    promote: boolean;
    openThread: boolean;
    openExternal: boolean;
    dismiss: boolean;
  };
  /** True iff the row renders an overflow (`...`) menu. Never true for an empty or external-link-only menu. */
  hasMenu: boolean;
}

/**
 * Computes direct link and overflow-menu visibility for a Factory Backlog intake row.
 *
 * Invariants:
 * - A valid external URL is ALWAYS surfaced as `directExternalUrl` on the row badge.
 * - An unsafe/malformed URL NEVER becomes `directExternalUrl` or a menu item.
 * - `hasMenu` is true iff at least one secondary action (`promote`, `openThread`,
 *   `dismiss`) exists; pure tracker rows with only `externalUrl` never render a
 *   redundant 1-item kebab menu.
 */
export function resolveBacklogRowActions(input: BacklogRowActionInput): BacklogRowActionModel {
  const directExternalUrl = input.safeExternalUrl
    ?? (input.externalUrl ? parseSafeFactoryExternalUrl(input.externalUrl) : undefined);
  const promote = input.hasTodo && input.canPromote;
  const openThread = input.hasSourceThread;
  const dismiss = input.hasTodo && input.canDismiss;
  const hasSecondaryActions = promote || openThread || dismiss;
  const openExternal = hasSecondaryActions && Boolean(directExternalUrl);

  return {
    ...(directExternalUrl ? { directExternalUrl } : {}),
    menuItems: {
      promote,
      openThread,
      openExternal,
      dismiss,
    },
    hasMenu: hasSecondaryActions,
  };
}
