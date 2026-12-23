import type { FactoryGitHubAuthorAssociation } from "@pwragent/shared/factory-delivery-loop";
import type { ForgeCiClient } from "../pr-status/forge-ci-client";
import type { ForgeRepository } from "../pr-status/forge-tool-contract";
import { parseAuthorAssociation } from "./factory-delivery-loop-github";

export interface HydratedGithubIssueRef {
  id: string;
  key: string;
  number: number;
  repository: string;
  title?: string;
  url?: string;
  state: "open" | "closed";
  stateReason?: "COMPLETED" | "NOT_PLANNED" | "REOPENED";
}

export interface HydratedGithubIssue {
  id: string;
  key: string;
  number: number;
  repository: string;
  title: string;
  body?: string;
  url: string;
  state: "open" | "closed";
  stateReason?: "COMPLETED" | "NOT_PLANNED" | "REOPENED";
  labels: string[];
  updatedAt: number;
  authorLogin?: string;
  /** `NONE` when GitHub did not say, so an unknown author is never trusted. */
  authorAssociation: FactoryGitHubAuthorAssociation;
  parent?: HydratedGithubIssueRef;
  subIssues: HydratedGithubIssueRef[];
  blockedBy: HydratedGithubIssueRef[];
}

export interface FactoryWorkItemDagGithubClientOptions {
  requestGithub: ForgeCiClient["requestGithub"];
  resolveRepository: (projectKey: string) => Promise<ForgeRepository | undefined>;
  isGithubEnabled?: () => boolean;
}

export const MAX_GITHUB_OPEN_ISSUES_PER_SYNC = 50;
export const MAX_GITHUB_CLOSED_ISSUES_PER_SYNC = 25;
export const MAX_GITHUB_RELATIONS_PER_ISSUE = 50;

export interface HydratedGithubIssuesSyncResult {
  issues: HydratedGithubIssue[];
  /** True only when open/closed issue lists and per-issue relation pages were not truncated. */
  complete: boolean;
}

export interface FactoryWorkItemDagGithubClient {
  fetchIssuesWithRelations(input: {
    projectKey: string;
    signal?: AbortSignal;
  }): Promise<HydratedGithubIssuesSyncResult>;
}

const GITHUB_ISSUE_REF_FIELDS = `
  id
  number
  title
  url
  state
  stateReason
  repository {
    nameWithOwner
  }
`;

const FETCH_GITHUB_ISSUES_WITH_RELATIONS_QUERY = `query($owner: String!, $name: String!) {
  repository(owner: $owner, name: $name) {
    openIssues: issues(first: 50, states: [OPEN], orderBy: { field: UPDATED_AT, direction: DESC }) {
      pageInfo {
        hasNextPage
      }
      nodes {
        id
        number
        title
        body
        url
        state
        stateReason
        updatedAt
        author {
          login
        }
        authorAssociation
        labels(first: 20) {
          nodes {
            name
          }
        }
        parent {${GITHUB_ISSUE_REF_FIELDS}}
        subIssues(first: 50) {
          pageInfo {
            hasNextPage
          }
          nodes {${GITHUB_ISSUE_REF_FIELDS}}
        }
        blockedBy(first: 50) {
          pageInfo {
            hasNextPage
          }
          nodes {${GITHUB_ISSUE_REF_FIELDS}}
        }
      }
    }
    closedIssues: issues(first: 25, states: [CLOSED], orderBy: { field: UPDATED_AT, direction: DESC }) {
      pageInfo {
        hasNextPage
      }
      nodes {
        id
        number
        title
        url
        state
        stateReason
        updatedAt
        author {
          login
        }
        authorAssociation
        labels(first: 20) {
          nodes {
            name
          }
        }
      }
    }
  }
}`;

const FETCH_GITHUB_ISSUES_FALLBACK_QUERY = `query($owner: String!, $name: String!) {
  repository(owner: $owner, name: $name) {
    openIssues: issues(first: 50, states: [OPEN], orderBy: { field: UPDATED_AT, direction: DESC }) {
      pageInfo {
        hasNextPage
      }
      nodes {
        id
        number
        title
        body
        url
        state
        stateReason
        updatedAt
        author {
          login
        }
        authorAssociation
        labels(first: 20) {
          nodes {
            name
          }
        }
      }
    }
    closedIssues: issues(first: 25, states: [CLOSED], orderBy: { field: UPDATED_AT, direction: DESC }) {
      pageInfo {
        hasNextPage
      }
      nodes {
        id
        number
        title
        url
        state
        stateReason
        updatedAt
        author {
          login
        }
        authorAssociation
        labels(first: 20) {
          nodes {
            name
          }
        }
      }
    }
  }
}`;

const SCHEMA_FIELD_ERROR_RE = /\bField\s+'(?:parent|subIssues|blockedBy)'\s+doesn't\s+exist\b/i;

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

function nonEmptyString(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function parseIsoMs(raw: unknown): number {
  if (typeof raw !== "string") return 0;
  const parsed = Date.parse(raw);
  return Number.isFinite(parsed) ? parsed : 0;
}

function parseState(raw: unknown): "open" | "closed" {
  return (nonEmptyString(raw) ?? "OPEN").toUpperCase() === "CLOSED" ? "closed" : "open";
}

function parseStateReason(raw: unknown): HydratedGithubIssue["stateReason"] {
  const upper = (nonEmptyString(raw) ?? "").toUpperCase();
  if (upper === "COMPLETED" || upper === "NOT_PLANNED" || upper === "REOPENED") {
    return upper;
  }
  return undefined;
}

export function parseGithubIssueAuthor(
  node: Record<string, unknown>,
): Pick<HydratedGithubIssue, "authorLogin" | "authorAssociation"> {
  const authorLogin = nonEmptyString(asRecord(node.author)?.login);
  return {
    ...(authorLogin ? { authorLogin } : {}),
    authorAssociation: parseAuthorAssociation(node.authorAssociation),
  };
}

export function githubIssueDagNodeId(repoNameWithOwner: string, issueNumber: number): string {
  return `github:issue:${repoNameWithOwner.trim().toLowerCase()}#${issueNumber}`;
}

export function githubIssueDisplayKey(
  repoNameWithOwner: string,
  issueNumber: number,
  defaultRepoNameWithOwner: string,
): string {
  return repoNameWithOwner.trim().toLowerCase() === defaultRepoNameWithOwner.trim().toLowerCase()
    ? `#${issueNumber}`
    : `${repoNameWithOwner.trim()}#${issueNumber}`;
}

function parseIssueRef(
  raw: unknown,
  defaultRepoNameWithOwner: string,
): HydratedGithubIssueRef | undefined {
  const rec = asRecord(raw);
  if (!rec) return undefined;
  const number = typeof rec.number === "number" && Number.isSafeInteger(rec.number) && rec.number > 0
    ? rec.number
    : undefined;
  if (!number) return undefined;
  const repoName = nonEmptyString(asRecord(rec.repository)?.nameWithOwner) ?? defaultRepoNameWithOwner;
  const stateReason = parseStateReason(rec.stateReason);
  const title = nonEmptyString(rec.title);
  const url = nonEmptyString(rec.url);
  return {
    id: githubIssueDagNodeId(repoName, number),
    key: githubIssueDisplayKey(repoName, number, defaultRepoNameWithOwner),
    number,
    repository: repoName,
    ...(title ? { title } : {}),
    ...(url ? { url } : {}),
    state: parseState(rec.state),
    ...(stateReason ? { stateReason } : {}),
  };
}

/**
 * Fallback parser for GitHub hosts that do not expose native `blockedBy` /
 * `subIssues` GraphQL fields yet. Extracts conventional markdown references:
 * - `Blocked by #123` / `Depends on owner/repo#45`
 * - `Parent: #100` / `Parent issue: owner/repo#100`
 * - Task-list sub-issue bullets `- [ ] #123` / `- [x] #123`
 */
export function extractMarkdownGithubIssueRelations(
  body: string | undefined,
  defaultRepoNameWithOwner: string,
  selfNumber: number,
): {
  parent?: HydratedGithubIssueRef;
  subIssues: HydratedGithubIssueRef[];
  blockedBy: HydratedGithubIssueRef[];
} {
  if (!body || !body.trim()) {
    return { subIssues: [], blockedBy: [] };
  }

  let parent: HydratedGithubIssueRef | undefined;
  const subIssues: HydratedGithubIssueRef[] = [];
  const blockedBy: HydratedGithubIssueRef[] = [];
  const seenBlocked = new Set<string>();
  const seenSub = new Set<string>();

  const buildRef = (repoMatch: string | undefined, numText: string, state: "open" | "closed" = "open"): HydratedGithubIssueRef | undefined => {
    const num = Number.parseInt(numText, 10);
    if (!Number.isSafeInteger(num) || num <= 0) return undefined;
    const repo = repoMatch?.trim() || defaultRepoNameWithOwner;
    if (repo.toLowerCase() === defaultRepoNameWithOwner.toLowerCase() && num === selfNumber) {
      return undefined;
    }
    return {
      id: githubIssueDagNodeId(repo, num),
      key: githubIssueDisplayKey(repo, num, defaultRepoNameWithOwner),
      number: num,
      repository: repo,
      state,
    };
  };

  const lines = body.split(/\r?\n/);
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;

    // Blocked by / Depends on
    if (/^(?:[-*]\s*)?(?:blocked\s+by|depends\s+on)\b/i.test(line)) {
      const refPattern = /(?:([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+))?#(\d+)\b/g;
      let match: RegExpExecArray | null;
      while ((match = refPattern.exec(line)) !== null) {
        const ref = buildRef(match[1], match[2]!);
        if (ref && !seenBlocked.has(ref.id)) {
          seenBlocked.add(ref.id);
          blockedBy.push(ref);
        }
      }
      continue;
    }

    // Parent issue reference
    if (!parent) {
      const parentMatch = line.match(/^(?:[-*]\s*)?parent(?:\s+issue)?\s*[:]\s*(?:([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+))?#(\d+)\b/i);
      if (parentMatch) {
        parent = buildRef(parentMatch[1], parentMatch[2]!);
        continue;
      }
    }

    // Task-list sub-issue bullet: `- [ ] #123` or `- [x] owner/repo#123`
    const taskMatch = line.match(/^[-*]\s+\[([ xX])\]\s+(?:([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+))?#(\d+)\b/);
    if (taskMatch) {
      const state: "open" | "closed" = taskMatch[1]?.toLowerCase() === "x" ? "closed" : "open";
      const ref = buildRef(taskMatch[2], taskMatch[3]!, state);
      if (ref && !seenSub.has(ref.id)) {
        seenSub.add(ref.id);
        subIssues.push(ref);
      }
    }
  }

  return {
    ...(parent ? { parent } : {}),
    subIssues,
    blockedBy,
  };
}

function isConnectionTruncated(conn: Record<string, unknown> | undefined, limit: number): boolean {
  if (!conn) return false;
  const pageInfo = asRecord(conn.pageInfo);
  if (typeof pageInfo?.hasNextPage === "boolean") {
    return pageInfo.hasNextPage;
  }
  const nodes = conn.nodes;
  return Array.isArray(nodes) && nodes.length >= limit;
}

export function parseGithubIssuesGraphqlResponse(
  raw: unknown,
  defaultRepoNameWithOwner: string,
  options: { parseBodyFallback?: boolean } = {},
): HydratedGithubIssuesSyncResult {
  const data = asRecord(asRecord(raw)?.data);
  const repository = asRecord(data?.repository);
  const openConn = asRecord(repository?.openIssues);
  const closedConn = asRecord(repository?.closedIssues);
  const openNodes = (openConn?.nodes as unknown[] | undefined) ?? [];
  const closedNodes = (closedConn?.nodes as unknown[] | undefined) ?? [];

  let truncated = !repository
    || isConnectionTruncated(openConn, MAX_GITHUB_OPEN_ISSUES_PER_SYNC)
    || isConnectionTruncated(closedConn, MAX_GITHUB_CLOSED_ISSUES_PER_SYNC);

  const parsed: HydratedGithubIssue[] = [];
  const seenIds = new Set<string>();

  for (const rawNode of [...openNodes, ...closedNodes]) {
    const node = asRecord(rawNode);
    if (!node) continue;
    const number = typeof node.number === "number" && Number.isSafeInteger(node.number) && node.number > 0
      ? node.number
      : undefined;
    const title = nonEmptyString(node.title);
    const url = nonEmptyString(node.url);
    if (!number || !title || !url) continue;

    const id = githubIssueDagNodeId(defaultRepoNameWithOwner, number);
    if (seenIds.has(id)) continue;
    seenIds.add(id);

    const body = typeof node.body === "string" && node.body.trim().length > 0
      ? node.body.slice(0, 16_384)
      : undefined;
    const state = parseState(node.state);
    const stateReason = parseStateReason(node.stateReason);
    const updatedAt = parseIsoMs(node.updatedAt);

    const labelNodes = (asRecord(node.labels)?.nodes as unknown[] | undefined) ?? [];
    const labels: string[] = [];
    for (const rawLabel of labelNodes) {
      const name = nonEmptyString(asRecord(rawLabel)?.name);
      if (name) labels.push(name);
    }

    let parent = parseIssueRef(node.parent, defaultRepoNameWithOwner);
    const subIssuesConn = asRecord(node.subIssues);
    if (isConnectionTruncated(subIssuesConn, MAX_GITHUB_RELATIONS_PER_ISSUE)) {
      truncated = true;
    }
    const subIssues: HydratedGithubIssueRef[] = [];
    const seenSub = new Set<string>();
    for (const rawSub of ((subIssuesConn?.nodes as unknown[] | undefined) ?? [])) {
      const ref = parseIssueRef(rawSub, defaultRepoNameWithOwner);
      if (ref && ref.id !== id && !seenSub.has(ref.id)) {
        seenSub.add(ref.id);
        subIssues.push(ref);
      }
    }

    const blockedByConn = asRecord(node.blockedBy);
    if (isConnectionTruncated(blockedByConn, MAX_GITHUB_RELATIONS_PER_ISSUE)) {
      truncated = true;
    }
    const blockedBy: HydratedGithubIssueRef[] = [];
    const seenBlocked = new Set<string>();
    for (const rawBlocker of ((blockedByConn?.nodes as unknown[] | undefined) ?? [])) {
      const ref = parseIssueRef(rawBlocker, defaultRepoNameWithOwner);
      if (ref && ref.id !== id && !seenBlocked.has(ref.id)) {
        seenBlocked.add(ref.id);
        blockedBy.push(ref);
      }
    }

    if (options.parseBodyFallback === true && body) {
      const fallback = extractMarkdownGithubIssueRelations(body, defaultRepoNameWithOwner, number);
      if (!parent && fallback.parent) {
        parent = fallback.parent;
      }
      for (const ref of fallback.subIssues) {
        if (!seenSub.has(ref.id)) {
          seenSub.add(ref.id);
          subIssues.push(ref);
        }
      }
      for (const ref of fallback.blockedBy) {
        if (!seenBlocked.has(ref.id)) {
          seenBlocked.add(ref.id);
          blockedBy.push(ref);
        }
      }
    }

    parsed.push({
      id,
      key: githubIssueDisplayKey(defaultRepoNameWithOwner, number, defaultRepoNameWithOwner),
      number,
      repository: defaultRepoNameWithOwner,
      title: title.slice(0, 512),
      ...(body ? { body } : {}),
      url,
      state,
      ...(stateReason ? { stateReason } : {}),
      labels,
      updatedAt,
      ...parseGithubIssueAuthor(node),
      ...(parent ? { parent } : {}),
      subIssues,
      blockedBy,
    });
  }

  // Reconcile state of referenced refs against the freshly fetched issues in this repo.
  const byId = new Map<string, HydratedGithubIssue>();
  for (const issue of parsed) {
    byId.set(issue.id, issue);
  }
  const reconcileRef = (ref: HydratedGithubIssueRef): HydratedGithubIssueRef => {
    const matched = byId.get(ref.id);
    if (!matched) return ref;
    return {
      ...ref,
      title: matched.title,
      url: matched.url,
      state: matched.state,
      ...(matched.stateReason ? { stateReason: matched.stateReason } : {}),
    };
  };

  return {
    issues: parsed.map((issue) => ({
      ...issue,
      ...(issue.parent ? { parent: reconcileRef(issue.parent) } : {}),
      subIssues: issue.subIssues.map(reconcileRef),
      blockedBy: issue.blockedBy.map(reconcileRef),
    })),
    complete: !truncated,
  };
}

export function parseGithubIssuesGraphqlPayload(
  raw: unknown,
  defaultRepoNameWithOwner: string,
  options: { parseBodyFallback?: boolean } = {},
): HydratedGithubIssue[] {
  return parseGithubIssuesGraphqlResponse(raw, defaultRepoNameWithOwner, options).issues;
}

function extractGraphqlErrors(raw: unknown): string[] {
  const errors = asRecord(raw)?.errors;
  if (!Array.isArray(errors)) return [];
  return errors
    .map((entry) => nonEmptyString(asRecord(entry)?.message))
    .filter((msg): msg is string => Boolean(msg));
}

export function createFactoryWorkItemDagGithubClient(
  options: FactoryWorkItemDagGithubClientOptions,
): FactoryWorkItemDagGithubClient {
  const fallbackHosts = new Set<string>();

  return {
    async fetchIssuesWithRelations({ projectKey, signal }): Promise<HydratedGithubIssuesSyncResult> {
      if (options.isGithubEnabled && !options.isGithubEnabled()) {
        return { issues: [], complete: false };
      }
      const repo = await options.resolveRepository(projectKey);
      if (!repo) {
        return { issues: [], complete: false };
      }
      const defaultRepoName = `${repo.owner}/${repo.repo}`;
      const hostKey = (repo.host || "github.com").trim().toLowerCase();

      if (!fallbackHosts.has(hostKey)) {
        try {
          const raw = await options.requestGithub(
            repo,
            {
              graphql: true,
              path: "",
              method: "POST",
              body: {
                query: FETCH_GITHUB_ISSUES_WITH_RELATIONS_QUERY,
                variables: { owner: repo.owner, name: repo.repo },
              },
            },
            signal,
          );
          const errors = extractGraphqlErrors(raw);
          if (errors.length === 0) {
            return parseGithubIssuesGraphqlResponse(raw, defaultRepoName, { parseBodyFallback: false });
          }
          if (errors.some((message) => SCHEMA_FIELD_ERROR_RE.test(message))) {
            fallbackHosts.add(hostKey);
          } else {
            throw new Error(errors.join("; "));
          }
        } catch (error) {
          if (signal?.aborted) throw error;
          const message = error instanceof Error ? error.message : String(error ?? "");
          if (SCHEMA_FIELD_ERROR_RE.test(message)) {
            fallbackHosts.add(hostKey);
          } else {
            throw error;
          }
        }
      }

      const fallbackRaw = await options.requestGithub(
        repo,
        {
          graphql: true,
          path: "",
          method: "POST",
          body: {
            query: FETCH_GITHUB_ISSUES_FALLBACK_QUERY,
            variables: { owner: repo.owner, name: repo.repo },
          },
        },
        signal,
      );
      const fallbackErrors = extractGraphqlErrors(fallbackRaw);
      if (fallbackErrors.length > 0) {
        throw new Error(fallbackErrors.join("; "));
      }
      return parseGithubIssuesGraphqlResponse(fallbackRaw, defaultRepoName, { parseBodyFallback: true });
    },
  };
}
