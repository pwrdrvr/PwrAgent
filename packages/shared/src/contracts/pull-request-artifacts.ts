import { canonicalForgeHost } from "../forge-hosts";
import { FORGE_PRODUCTS } from "../forge-product";
import { pullRequestUrlForge } from "../pull-request-merge-offer";
import type { PrSummary } from "./navigation";

export const PULL_REQUEST_ARTIFACTS_LIST_CHANNEL = "pwragent:pull-request-artifacts:list";
export const PULL_REQUEST_ARTIFACTS_PUBLISH_REVIEW_CHANNEL = "pwragent:pull-request-artifacts:publish-review";

/** Default artifact name when publishing a PwrAgent code review to a GitHub PR's Artifacts tab. */
export const DEFAULT_REVIEW_ARTIFACT_NAME = "PwrAgent Code Review";
export const MAX_REVIEW_ARTIFACT_BODY_BYTES = 1024 * 1024;

export type PullRequestArtifactTarget = Pick<PrSummary, "provider" | "org" | "repo" | "number" | "url">;

export type ParsedGithubPullRequestArtifactTarget = {
  host: string;
  org: string;
  repo: string;
  number: number;
  artifactsTabUrl: string;
};

export type ParsedPullRequestArtifactLink =
  | {
      kind: "item";
      pr: PullRequestArtifactTarget;
      artifactNumber: number;
      artifactsTabUrl: string;
      url: string;
    }
  | {
      kind: "tab";
      pr: PullRequestArtifactTarget;
      artifactsTabUrl: string;
      url: string;
    };

/**
 * Metadata for one GitHub Pull Request Artifact shown in the desktop UI.
 * Deliberately excludes `body`: raw `embedded_html` is never rendered inside
 * PwrAgent's Electron renderer and always opens in the system browser via `url`.
 */
export type PullRequestArtifactListItem = {
  number: number;
  name: string;
  type?: string;
  commitOid?: string | null;
  creator?: string;
  createdAt?: string;
  updatedAt?: string;
  /** Validated HTTPS GitHub artifact URL. */
  url: string;
};

export type PullRequestArtifactErrorCode =
  | "unsupported_provider"
  | "provider_disabled"
  | "unauthenticated"
  | "not_found"
  | "forbidden"
  | "rate_limited"
  | "invalid_arguments"
  | "unavailable"
  | "failed";

export type ListPullRequestArtifactsRequest = {
  pr: PullRequestArtifactTarget;
  /** Default `"all"` so the count matches GitHub's PR Artifacts tab. */
  commitOid?: "current" | "all";
};

export type ListPullRequestArtifactsResponse =
  | {
      ok: true;
      artifacts: PullRequestArtifactListItem[];
      hasMore: boolean;
      artifactsTabUrl: string;
    }
  | {
      ok: false;
      code: PullRequestArtifactErrorCode;
      message: string;
      artifactsTabUrl?: string;
    };

export type PublishReviewArtifactRequest = {
  pr: PullRequestArtifactTarget;
  artifactName?: string;
  markdownBody: string;
  /** Optional commit SHA (`""` creates an unassociated artifact; omitted binds to PR head). */
  commitOid?: string;
};

export type PublishReviewArtifactResponse =
  | {
      ok: true;
      created: boolean;
      artifact: PullRequestArtifactListItem;
      artifactsTabUrl: string;
    }
  | {
      ok: false;
      code: PullRequestArtifactErrorCode;
      message: string;
    };

const HTTPS_GITHUB_PR_URL_PATTERN =
  /^https:\/\/([^/?#:@\s]+(?::\d{1,5})?)\/([^/?#\s]+)\/([^/?#\s]+)\/pull\/([1-9]\d*)(?:\/[^?#\s]*)?(?:\?[^#\s]*)?(?:#[^\s]*)?$/i;

const HTTPS_PATH_URL_PATTERN =
  /^https:\/\/([^/?#:@\s]+(?::\d{1,5})?)(\/[^?#\s]*)(?:\?[^#\s]*)?(?:#[^\s]*)?$/i;

function hasControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

function decodeSafePathSegment(raw: string): string | undefined {
  let decoded: string;
  try {
    decoded = decodeURIComponent(raw);
  } catch {
    return undefined;
  }
  const trimmed = decoded.trim();
  if (
    !trimmed
    || trimmed !== decoded
    || trimmed === "."
    || trimmed === ".."
    || trimmed.includes("/")
    || trimmed.includes("\\")
    || hasControlChar(trimmed)
  ) {
    return undefined;
  }
  return decoded;
}

/**
 * Parses a GitHub PR reference into a canonical HTTPS repository + PR number +
 * Artifacts tab URL. Rejects GitLab MRs, non-HTTPS URLs, credentials, and
 * malformed path segments.
 */
export function parseGithubPullRequestArtifactTarget(
  pr: PullRequestArtifactTarget,
): ParsedGithubPullRequestArtifactTarget | undefined {
  if (typeof pr?.url !== "string" || hasControlChar(pr.url)) return undefined;
  const rawUrl = pr.url.trim();
  if (!rawUrl) return undefined;
  if (pullRequestUrlForge(rawUrl) !== "github") return undefined;
  const match = HTTPS_GITHUB_PR_URL_PATTERN.exec(rawUrl);
  if (!match) return undefined;

  const host = canonicalForgeHost(match[1]);
  const org = decodeSafePathSegment(match[2]!);
  const repo = decodeSafePathSegment(match[3]!);
  const urlNumber = Number(match[4]);
  if (!host || !org || !repo || !Number.isSafeInteger(urlNumber) || urlNumber < 1) {
    return undefined;
  }
  if (Number.isSafeInteger(pr.number) && pr.number >= 1 && pr.number !== urlNumber) {
    return undefined;
  }

  return {
    host,
    org,
    repo,
    number: urlNumber,
    artifactsTabUrl: `https://${host}/${encodeURIComponent(org)}/${encodeURIComponent(repo)}/pull/${urlNumber}/artifacts`,
  };
}

/** Returns the validated HTTPS GitHub PR Artifacts tab URL, or undefined for non-GitHub/invalid PRs. */
export function githubPullRequestArtifactsUrl(pr: PullRequestArtifactTarget): string | undefined {
  return parseGithubPullRequestArtifactTarget(pr)?.artifactsTabUrl;
}

/** Returns the validated HTTPS URL for one GitHub PR artifact number. */
export function githubPullRequestArtifactItemUrl(
  pr: PullRequestArtifactTarget,
  artifactNumber: number,
): string | undefined {
  if (!Number.isSafeInteger(artifactNumber) || artifactNumber < 1) return undefined;
  const target = parseGithubPullRequestArtifactTarget(pr);
  return target ? `${target.artifactsTabUrl}/${artifactNumber}` : undefined;
}

/**
 * Validates a forge-supplied artifact `html_url` against the PR's exact HTTPS
 * host and `/<org>/<repo>/pull/<number>/artifacts` path prefix, falling back to
 * the canonical artifact URL on any mismatch or unsafe URL.
 */
export function sanitizePullRequestArtifactUrl(
  candidateUrl: unknown,
  pr: PullRequestArtifactTarget,
  artifactNumber: number,
): string | undefined {
  const target = parseGithubPullRequestArtifactTarget(pr);
  if (!target || !Number.isSafeInteger(artifactNumber) || artifactNumber < 1) return undefined;
  const fallback = `${target.artifactsTabUrl}/${artifactNumber}`;
  if (typeof candidateUrl !== "string" || hasControlChar(candidateUrl)) return fallback;
  const trimmed = candidateUrl.trim();
  if (!trimmed) return fallback;
  const match = HTTPS_PATH_URL_PATTERN.exec(trimmed);
  if (!match) return fallback;
  const host = canonicalForgeHost(match[1]);
  if (!host || host !== target.host) return fallback;

  const rawSegments = match[2]!.split("/").filter(Boolean);
  if (rawSegments.length < 5) return fallback;
  const decodedSegments: string[] = [];
  for (const segment of rawSegments) {
    const decoded = decodeSafePathSegment(segment);
    if (!decoded) return fallback;
    decodedSegments.push(decoded);
  }
  if (
    decodedSegments[0]!.toLowerCase() !== target.org.toLowerCase()
    || decodedSegments[1]!.toLowerCase() !== target.repo.toLowerCase()
    || decodedSegments[2] !== "pull"
    || decodedSegments[3] !== String(target.number)
    || decodedSegments[4] !== "artifacts"
  ) {
    return fallback;
  }

  return `https://${host}/${decodedSegments.map(encodeURIComponent).join("/")}`;
}

/** Returns true when `value` is `""` (unassociated) or a 40/64-char hex commit SHA. */
export function isValidArtifactCommitOid(value: unknown): value is string {
  return typeof value === "string" && (value === "" || /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/i.test(value));
}

const POSITIVE_INT_SEGMENT = /^[1-9]\d*$/;

/**
 * Parses a GitHub Pull Request Artifact item URL (`.../pull/<N>/artifacts/<K>`)
 * or Artifacts tab URL (`.../pull/<N>/artifacts`).
 *
 * Uses the same HTTPS/host/segment safety rules as `parseGithubPullRequestArtifactTarget`.
 * Any other PR sub-path (`/files`, `/commits`, `/artifacts/1/extra`, `/artifacts/0`,
 * `/artifacts/abc`) returns `undefined` so callers keep the ordinary PR chip.
 */
export function parsePullRequestArtifactUrl(
  href: string,
): ParsedPullRequestArtifactLink | undefined {
  if (typeof href !== "string" || hasControlChar(href)) return undefined;
  const trimmed = href.trim();
  if (!trimmed) return undefined;
  const match = HTTPS_PATH_URL_PATTERN.exec(trimmed);
  if (!match) return undefined;
  const host = canonicalForgeHost(match[1]);
  if (!host || host === FORGE_PRODUCTS.gitlab.saasHost) return undefined;

  const rawPath = match[2]!;
  const normalizedPath = rawPath.endsWith("/") ? rawPath.slice(0, -1) : rawPath;
  const rawSegments = normalizedPath.slice(1).split("/");
  if (rawSegments.length !== 5 && rawSegments.length !== 6) return undefined;
  if (rawSegments[2] !== "pull" || rawSegments[4] !== "artifacts") return undefined;

  const prNumberText = rawSegments[3]!;
  if (!POSITIVE_INT_SEGMENT.test(prNumberText)) return undefined;
  const prNumber = Number(prNumberText);
  if (!Number.isSafeInteger(prNumber) || prNumber < 1) return undefined;

  const org = decodeSafePathSegment(rawSegments[0]!);
  const repo = decodeSafePathSegment(rawSegments[1]!);
  if (!org || !repo) return undefined;

  const prUrl = `https://${host}/${encodeURIComponent(org)}/${encodeURIComponent(repo)}/pull/${prNumber}`;
  const pr: PullRequestArtifactTarget = {
    provider: host,
    org,
    repo,
    number: prNumber,
    url: prUrl,
  };
  const parsedTarget = parseGithubPullRequestArtifactTarget(pr);
  if (!parsedTarget) return undefined;

  if (rawSegments.length === 5) {
    return {
      kind: "tab",
      pr,
      artifactsTabUrl: parsedTarget.artifactsTabUrl,
      url: parsedTarget.artifactsTabUrl,
    };
  }

  const artifactNumberText = rawSegments[5]!;
  if (!POSITIVE_INT_SEGMENT.test(artifactNumberText)) return undefined;
  const artifactNumber = Number(artifactNumberText);
  if (!Number.isSafeInteger(artifactNumber) || artifactNumber < 1) return undefined;

  const itemUrl = githubPullRequestArtifactItemUrl(pr, artifactNumber);
  if (!itemUrl) return undefined;

  return {
    kind: "item",
    pr,
    artifactNumber,
    artifactsTabUrl: parsedTarget.artifactsTabUrl,
    url: itemUrl,
  };
}

/**
 * Case-insensitive PR identity key shared by the artifacts store and shelf:
 * `lower(host)/lower(org)/lower(repo)#N`.
 */
export function pullRequestArtifactPrKey(pr: PullRequestArtifactTarget): string | undefined {
  const parsed = parseGithubPullRequestArtifactTarget(pr);
  if (!parsed) return undefined;
  return `${parsed.host.toLowerCase()}/${parsed.org.toLowerCase()}/${parsed.repo.toLowerCase()}#${parsed.number}`;
}

/**
 * Case-insensitive artifact link identity key:
 * `lower(host)/lower(org)/lower(repo)#N/K` for an item, or
 * `lower(host)/lower(org)/lower(repo)#N` for the tab.
 */
export function pullRequestArtifactKey(link: ParsedPullRequestArtifactLink): string {
  const host = canonicalForgeHost(link.pr.provider)
    ?? parseGithubPullRequestArtifactTarget(link.pr)?.host
    ?? link.pr.provider.toLowerCase();
  const base = `${host.toLowerCase()}/${link.pr.org.toLowerCase()}/${link.pr.repo.toLowerCase()}#${link.pr.number}`;
  return link.kind === "item" ? `${base}/${link.artifactNumber}` : base;
}
