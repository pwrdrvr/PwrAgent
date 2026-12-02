import type { ThreadTodo, ThreadTodoProject } from "./contracts/thread-todos";
import type { ProjectRepositoryIdentity } from "./federation-project-match";

const GITHUB_PR_URL = /^https:\/\/([^/\s?#]+)\/([^/\s?#]+)\/([^/\s?#]+)\/pull\/\d+(?:[/?#]|$)/i;
const GITLAB_MR_URL = /^https:\/\/([^/\s?#]+)\/([^/\s?#]+(?:\/[^/\s?#]+)+)\/-\/merge_requests\/\d+(?:[/?#]|$)/i;

/**
 * Normalizes a canonical repository identity (`provider/org/repo`, e.g.
 * `github.com/pwrdrvr/pwragent`) for cross-machine matching. Returns
 * `undefined` when the input does not carry at least `host/owner/repo`.
 */
export function normalizeCanonicalRepositoryKey(value: string | undefined): string | undefined {
  if (typeof value !== "string") return undefined;
  let normalized = value.trim();
  if (!normalized || /\s/.test(normalized)) return undefined;
  // Normalize standard URL schemes (`https://`, `http://`, `ssh://`, `git://`)
  // and SCP-style SSH remotes (`git@github.com:org/repo.git`).
  normalized = normalized.replace(/^(?:https?|ssh|git):\/\//i, "");
  const scpMatch = /^(?:[^/@:]+@)?([^/:]+):([^/].*)$/.exec(normalized);
  if (scpMatch) {
    normalized = `${scpMatch[1]}/${scpMatch[2]}`;
  } else {
    normalized = normalized.replace(/^[^/@]+@/, "");
  }
  normalized = normalized.replace(/\/+$/, "").replace(/\.git$/i, "").replace(/\/+$/, "");
  const parts = normalized.split("/").filter(Boolean);
  if (parts.length < 3) return undefined;
  const host = parts[0]!.replace(/:\d+$/, "");
  if (!host.includes(".") && host.toLowerCase() !== "localhost") return undefined;
  return [host, ...parts.slice(1)].join("/").toLowerCase();
}

/** Canonical `host/owner/repo` key for a GitHub (or compatible forge) repository. */
export function canonicalRepositoryKeyFromOrigin(origin: {
  host?: string;
  owner: string;
  repository?: string;
  name?: string;
}): string | undefined {
  const repo = origin.repository ?? origin.name;
  if (!origin.owner || !repo) return undefined;
  return normalizeCanonicalRepositoryKey(`${origin.host ?? "github.com"}/${origin.owner}/${repo}`);
}

/** Extracts canonical `host/owner/repo` from a pull/merge request URL when present. */
export function canonicalRepositoryKeyFromPrUrl(url: string | undefined): string | undefined {
  if (typeof url !== "string" || !url.trim()) return undefined;
  const trimmed = url.trim();
  const github = GITHUB_PR_URL.exec(trimmed);
  if (github) {
    return normalizeCanonicalRepositoryKey(`${github[1]}/${github[2]}/${github[3]}`);
  }
  const gitlab = GITLAB_MR_URL.exec(trimmed);
  if (gitlab) {
    return normalizeCanonicalRepositoryKey(`${gitlab[1]}/${gitlab[2]}`);
  }
  return undefined;
}

/** Collects all deduplicated normalized canonical repository keys from a project/origin source. */
export function collectCanonicalRepositoryKeys(source: (ProjectRepositoryIdentity & {
  origin?: { host?: string; owner: string; repository?: string; name?: string };
}) | undefined): string[] {
  if (!source) return [];
  const keys = new Set<string>();
  const primary = normalizeCanonicalRepositoryKey(source.repositoryKey);
  if (primary) keys.add(primary);
  for (const key of source.repositoryKeys ?? []) {
    const normalized = normalizeCanonicalRepositoryKey(key);
    if (normalized) keys.add(normalized);
  }
  if (source.origin) {
    const fromOrigin = canonicalRepositoryKeyFromOrigin(source.origin);
    if (fromOrigin) keys.add(fromOrigin);
  }
  return [...keys];
}

/** Extracts normalized canonical repository keys directly from a `ThreadTodoProject`. */
export function todoProjectCanonicalRepositoryKeys(project: ThreadTodoProject | undefined): string[] {
  return collectCanonicalRepositoryKeys(project);
}

/**
 * Resolves canonical repository keys for a to-do card from its effective project
 * (`targetProject ?? sourceProject`) and, when an older owner did not project
 * `repositoryKey`, from explicit repository-scoped actions (`merge_pull_request`
 * URL, `add_forge_hands_off_rule.repository`, or `ciApprovals[].repository`).
 */
export function todoCardCanonicalRepositoryKeys(
  card: Pick<ThreadTodo, "sourceProject" | "targetProject" | "action" | "ciApprovals">,
): string[] {
  const project = card.targetProject ?? card.sourceProject;
  const fromProject = todoProjectCanonicalRepositoryKeys(project);
  if (fromProject.length > 0) return fromProject;

  const fallback = new Set<string>();
  if (card.action?.type === "merge_pull_request") {
    const key = canonicalRepositoryKeyFromPrUrl(card.action.pullRequest);
    if (key) fallback.add(key);
  } else if (card.action?.type === "start_review" && card.action.pullRequest) {
    const key = canonicalRepositoryKeyFromPrUrl(card.action.pullRequest);
    if (key) fallback.add(key);
  } else if (card.action?.type === "add_forge_hands_off_rule") {
    const key = normalizeCanonicalRepositoryKey(card.action.repository)
      ?? normalizeCanonicalRepositoryKey(`github.com/${card.action.repository}`);
    if (key) fallback.add(key);
  }
  for (const approval of card.ciApprovals ?? []) {
    const fromUrl = approval.url ? canonicalRepositoryKeyFromPrUrl(approval.url) : undefined;
    if (fromUrl) {
      fallback.add(fromUrl);
      continue;
    }
    if (approval.repository) {
      const key = normalizeCanonicalRepositoryKey(approval.repository)
        ?? normalizeCanonicalRepositoryKey(`github.com/${approval.repository}`);
      if (key) fallback.add(key);
    }
  }
  return [...fallback];
}

/** Returns true when two sets/lists of canonical repository keys share at least one identity. */
export function sharesCanonicalRepository(
  left: ReadonlySet<string> | readonly string[],
  right: ReadonlySet<string> | readonly string[],
): boolean {
  const rightSet = right instanceof Set ? right : new Set(right);
  if (rightSet.size === 0) return false;
  for (const key of left) {
    if (rightSet.has(key)) return true;
  }
  return false;
}
