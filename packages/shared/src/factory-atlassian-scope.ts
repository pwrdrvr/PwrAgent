/**
 * Validation and normalization for Factory's Jira and Confluence scope.
 *
 * The same rules apply to `.pwragent/FACTORY.md` intake keys, the
 * `set_atlassian_scope` command, and the agent tool, so a value one path
 * accepts is never rejected by another.
 */

// This package compiles without DOM or Node types. Every runtime it ships to
// (Electron main, renderer, Node tests) has the WHATWG URL global.
type ParsedUrl = {
  protocol: string;
  hostname: string;
  username: string;
  password: string;
  port: string;
  pathname: string;
  searchParams: { get(name: string): string | null };
};
declare const URL: new (input: string) => ParsedUrl;

export const MAX_ATLASSIAN_JQL_LENGTH = 1_000;
export const MAX_ATLASSIAN_PRD_PAGES = 10;

const CLOUD_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SITE_HOST = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.(?:atlassian\.net|jira\.com)$/;
const JIRA_PROJECT_KEY = /^[A-Z][A-Z0-9_]{0,31}$/;
const JIRA_ISSUE_KEY = /^[A-Z][A-Z0-9_]{0,31}-[1-9]\d{0,9}$/;
const CONFLUENCE_SPACE_KEY = /^~?[A-Za-z0-9_-]{1,64}$/;
const CONFLUENCE_PAGE_ID = /^\d{1,20}$/;
const CONFLUENCE_TINY_LINK = /^[A-Za-z0-9_-]{4,16}$/;
const ORDER_BY = /\border\s+by\b/i;

function hasControlCharacter(text: string): boolean {
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if ((code < 0x20 && code !== 0x09 && code !== 0x0a && code !== 0x0d) || code === 0x7f) return true;
  }
  return false;
}

/**
 * An Atlassian site as a lowercase host (`example.atlassian.net`) or a cloud
 * ID. Accepts a pasted site URL. Returns undefined for anything else.
 */
export function normalizeAtlassianSite(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 255) return undefined;
  if (CLOUD_ID.test(trimmed)) return trimmed.toLowerCase();
  let host = trimmed.toLowerCase();
  if (/^https?:\/\//.test(host)) {
    try {
      const url = new URL(host);
      if (url.protocol !== "https:" || url.username || url.password || url.port) return undefined;
      host = url.hostname;
    } catch {
      return undefined;
    }
  } else if (host.endsWith("/")) {
    host = host.slice(0, -1);
  }
  return SITE_HOST.test(host) ? host : undefined;
}

/** A Jira project key in canonical uppercase, or undefined. */
export function normalizeJiraProjectKey(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const upper = value.trim().toUpperCase();
  return JIRA_PROJECT_KEY.test(upper) ? upper : undefined;
}

export function isJiraIssueKey(value: string): boolean {
  return JIRA_ISSUE_KEY.test(value);
}

/**
 * Extra JQL that Factory ANDs onto its own project clause. Rejects text that
 * would reorder results (Factory sets the order), control characters, and
 * unbalanced parentheses or quotes, which could escape the `AND ( … )` wrapper.
 */
export function normalizeAtlassianJql(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > MAX_ATLASSIAN_JQL_LENGTH) return undefined;
  if (hasControlCharacter(trimmed) || ORDER_BY.test(trimmed)) return undefined;
  return isBalancedJql(trimmed) ? trimmed : undefined;
}

function isBalancedJql(text: string): boolean {
  let depth = 0;
  let quote: string | undefined;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]!;
    if (quote) {
      if (ch === "\\") {
        i += 1;
        continue;
      }
      if (ch === quote) quote = undefined;
      continue;
    }
    if (ch === "\"" || ch === "'") {
      quote = ch;
    } else if (ch === "(") {
      depth += 1;
    } else if (ch === ")") {
      depth -= 1;
      if (depth < 0) return false;
    }
  }
  return depth === 0 && quote === undefined;
}

export function normalizeConfluenceSpaceKey(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return CONFLUENCE_SPACE_KEY.test(trimmed) ? trimmed : undefined;
}

/** A Confluence page reference: a numeric page ID or a tiny-link ID, and its site when known. */
export interface ConfluencePageRef {
  pageId: string;
  site?: string;
}

/**
 * Reads a page ID, a `…/wiki/spaces/KEY/pages/<id>/…` URL, a
 * `…/wiki/pages/viewpage.action?pageId=<id>` URL, or a `…/wiki/x/<tiny>` link
 * on an Atlassian site. Anything else is not a Confluence page.
 */
export function parseConfluencePageRef(value: unknown): ConfluencePageRef | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (CONFLUENCE_PAGE_ID.test(trimmed)) return { pageId: trimmed };
  let url: ParsedUrl;
  try {
    url = new URL(trimmed);
  } catch {
    return undefined;
  }
  if (url.protocol !== "https:" || url.username || url.password || url.port) return undefined;
  const site = normalizeAtlassianSite(url.hostname);
  if (!site) return undefined;
  const segments = url.pathname.split("/").filter(Boolean);
  if (segments[0] !== "wiki") return undefined;
  const pagesIndex = segments.indexOf("pages");
  const afterPages = pagesIndex >= 0 ? segments[pagesIndex + 1] : undefined;
  if (afterPages && CONFLUENCE_PAGE_ID.test(afterPages)) return { pageId: afterPages, site };
  const queryId = url.searchParams.get("pageId");
  if (queryId && CONFLUENCE_PAGE_ID.test(queryId)) return { pageId: queryId, site };
  if (segments[1] === "x" && segments[2] && CONFLUENCE_TINY_LINK.test(segments[2])) {
    return { pageId: segments[2], site };
  }
  return undefined;
}

const EMBEDDED_HTTPS_URL = /https:\/\/[^\s"'<>()[\]{}|\\^`]+/g;

/** Identifies a page: IDs are unique per site, so the key carries the site. */
export function confluencePageRefKey(ref: ConfluencePageRef): string {
  return `${ref.site ?? ""}/${ref.pageId}`;
}

/** Distinct Confluence page refs linked from free text, in first-seen order, capped. */
export function extractConfluencePageRefs(
  text: string,
  limit = MAX_ATLASSIAN_PRD_PAGES,
): ConfluencePageRef[] {
  const refs: ConfluencePageRef[] = [];
  const seen = new Set<string>();
  for (const match of text.matchAll(EMBEDDED_HTTPS_URL)) {
    if (refs.length >= limit) break;
    const ref = parseConfluencePageRef(match[0].replace(/[.,;:!?]+$/, ""));
    if (!ref || seen.has(confluencePageRefKey(ref))) continue;
    seen.add(confluencePageRefKey(ref));
    refs.push(ref);
  }
  return refs;
}

/** Quotes a value for a JQL or CQL string literal. */
export function quoteAtlassianQueryValue(value: string): string {
  return `"${value.replace(/\\/g, "\\\\").replace(/"/g, "\\\"")}"`;
}

/**
 * The JQL Factory sends for a scope: the project clause, the operator's extra
 * JQL in parentheses, and Factory's own order. Returns undefined when the
 * project key or extra JQL is invalid.
 */
export function buildAtlassianScopeJql(input: {
  projectKey: string;
  extraJql?: string | null;
  orderBy?: string;
}): string | undefined {
  const projectKey = normalizeJiraProjectKey(input.projectKey);
  if (!projectKey) return undefined;
  let jql = `project = ${quoteAtlassianQueryValue(projectKey)}`;
  if (input.extraJql !== undefined && input.extraJql !== null && input.extraJql.trim() !== "") {
    const extra = normalizeAtlassianJql(input.extraJql);
    if (!extra) return undefined;
    jql += ` AND (${extra})`;
  }
  return `${jql} ORDER BY ${input.orderBy ?? "updated DESC"}`;
}
