/**
 * Issues and GitHub stacks named by a transcript link, beside the PR chips
 * that `SetTranscriptPullRequestsRequest` serves.
 *
 * GitHub numbers issues, pull requests and stacks from one sequence per
 * repository, so a number has exactly one kind and keeps it. GitLab numbers
 * issues and merge requests separately and has no numbered stacks, so a
 * GitLab reference here is always an issue.
 *
 * Only the exact `https://github.com` and `https://gitlab.com` origins parse.
 * A URL in authored text never authorizes sending credentials to its host;
 * self-hosted links stay plain links.
 */

export type ForgeReferenceForge = "github" | "gitlab";

/** What the authored URL's path claims. GitHub redirects between issue and PR paths, so it is a hint only. */
export type ForgeReferencePathKind = "issue" | "pull_request" | "stack";

export type ForgeReferenceIdentity = {
  forge: ForgeReferenceForge;
  /** `github.com` or `gitlab.com`. */
  host: string;
  /** GitHub owner, or the GitLab namespace path (`group/subgroup`). */
  owner: string;
  repo: string;
  number: number;
};

export type ParsedForgeReference = ForgeReferenceIdentity & {
  pathKind: ForgeReferencePathKind;
  /** The authored URL. */
  url: string;
};

/**
 * Issue state. GitHub reports why an issue closed; GitLab does not, so a
 * closed GitLab issue is `closed`.
 */
export type ForgeIssueState = "open" | "completed" | "not_planned" | "closed";

export type ForgeIssueSummary = ForgeReferenceIdentity & {
  kind: "issue";
  url: string;
  title?: string;
  state: ForgeIssueState;
  /** Epoch ms. */
  createdAt?: number;
  closedAt?: number;
  labels?: string[];
};

export type ForgeStackLayerSummary = {
  number: number;
  title?: string;
  state: "open" | "closed" | "merged";
  draft?: boolean;
  /** Epoch ms. */
  mergedAt?: number;
  url: string;
};

export type ForgeStackSummary = ForgeReferenceIdentity & {
  kind: "stack";
  url: string;
  /** The stack's base branch. */
  trunk?: string;
  open: boolean;
  /** Bottom first. */
  layers: ForgeStackLayerSummary[];
};

/** The number is a pull request: the chip becomes a PR chip for `url`. */
export type ForgePullRequestReference = ForgeReferenceIdentity & {
  kind: "pull_request";
  url: string;
};

/** No issue, PR or stack with this number that the viewer can read. */
export type ForgeMissingReference = ForgeReferenceIdentity & {
  kind: "missing";
};

export type ForgeReferenceResolution =
  | ForgeIssueSummary
  | ForgeStackSummary
  | ForgePullRequestReference
  | ForgeMissingReference;

/** Ephemeral, window-owned interest in issue and stack links. */
export type SetTranscriptForgeReferencesRequest = {
  updates: { url: string; visible: boolean }[];
  removedUrls: string[];
};

export type TranscriptForgeReferenceStatuses = {
  statuses: { key: string; reference: ForgeReferenceResolution; fetchedAt: number }[];
};

/** The WHATWG URL fields this module reads; the package has no DOM or Node lib. */
type ParsedUrl = {
  protocol: string;
  username: string;
  password: string;
  port: string;
  hostname: string;
  pathname: string;
};
declare const URL: new (input: string) => ParsedUrl;

const GITHUB_PATH = /^\/([^/]+)\/([^/]+)\/(issues|pull|stack)\/([1-9]\d*)(?:\/.*)?$/;
const GITLAB_PATH = /^\/(.+)\/([^/]+)\/-\/(issues|work_items)\/([1-9]\d*)(?:\/.*)?$/;

function decodeSegment(value: string): string | undefined {
  try {
    const decoded = decodeURIComponent(value);
    return decoded && !decoded.includes("/") ? decoded : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Parse a github.com issue, PR or stack URL, or a gitlab.com issue or work
 * item URL. Anything else, including other hosts, credentials, a port or a
 * non-HTTPS scheme, is undefined.
 */
export function parseForgeReferenceUrl(value: string | undefined): ParsedForgeReference | undefined {
  if (!value) return undefined;
  let parsed: ParsedUrl;
  try {
    parsed = new URL(value);
  } catch {
    return undefined;
  }
  if (parsed.protocol !== "https:" || parsed.username || parsed.password || parsed.port) return undefined;
  const host = parsed.hostname.toLowerCase();
  if (host === "github.com") {
    const match = GITHUB_PATH.exec(parsed.pathname);
    if (!match) return undefined;
    const owner = decodeSegment(match[1]!);
    const repo = decodeSegment(match[2]!);
    const number = Number.parseInt(match[4]!, 10);
    if (!owner || !repo || !Number.isSafeInteger(number)) return undefined;
    const marker = match[3]!;
    return {
      forge: "github",
      host,
      owner,
      repo,
      number,
      pathKind: marker === "issues" ? "issue" : marker === "pull" ? "pull_request" : "stack",
      url: value,
    };
  }
  if (host === "gitlab.com") {
    const match = GITLAB_PATH.exec(parsed.pathname);
    if (!match) return undefined;
    const namespace = match[1]!.split("/").map(decodeSegment);
    const repo = decodeSegment(match[2]!);
    const number = Number.parseInt(match[4]!, 10);
    if (!repo || namespace.some((part) => !part) || !Number.isSafeInteger(number)) return undefined;
    return {
      forge: "gitlab",
      host,
      owner: namespace.join("/"),
      repo,
      number,
      pathKind: "issue",
      url: value,
    };
  }
  return undefined;
}

/**
 * One key per number that can only name one thing. A GitHub number is shared
 * by issues, PRs and stacks, so the key has no kind. GitLab names issues apart
 * from merge requests, so its key says `issues`. Both forges match names
 * without regard to case.
 */
export function forgeReferenceKey(identity: ForgeReferenceIdentity): string {
  const repository = `${identity.host}/${identity.owner}/${identity.repo}`.toLowerCase();
  return identity.forge === "github"
    ? `${repository}#${identity.number}`
    : `${repository}/issues#${identity.number}`;
}

function repositoryPath(identity: ForgeReferenceIdentity): string {
  return [...identity.owner.split("/"), identity.repo].map(encodeURIComponent).join("/");
}

/** The canonical web page for a resolved kind. */
export function forgeReferenceWebUrl(
  identity: ForgeReferenceIdentity,
  kind: "issue" | "pull_request" | "stack",
): string {
  const base = `https://${identity.host}/${repositoryPath(identity)}`;
  if (identity.forge === "gitlab") {
    return kind === "pull_request"
      ? `${base}/-/merge_requests/${identity.number}`
      : `${base}/-/issues/${identity.number}`;
  }
  const marker = kind === "issue" ? "issues" : kind === "pull_request" ? "pull" : "stack";
  return `${base}/${marker}/${identity.number}`;
}

/** The chip label: `org/repo#12`, or `#12` without the repository. */
export function forgeReferenceLabel(identity: ForgeReferenceIdentity, showRepository: boolean): string {
  return showRepository ? `${identity.owner}/${identity.repo}#${identity.number}` : `#${identity.number}`;
}
