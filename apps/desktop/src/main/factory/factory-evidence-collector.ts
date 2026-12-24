import path from "node:path";
import { deriveFactoryEvidence } from "@pwragent/owner-core/factory-evidence";
import { buildPullRequestStatusKey, type PrSummary } from "@pwragent/shared/contracts/navigation";
import type { ThreadReview } from "@pwragent/shared/contracts/thread-reviews";
import { isFactoryProjectKey } from "@pwragent/shared/factory-federation";
import {
  classifyFactoryPrScope,
  FACTORY_PROJECT_PAGE_LIMIT,
  FACTORY_REMOTE_PR_SEARCH_LIMIT,
  factoryPrImportDecision,
  factoryPullRequestHasLinkedThread,
  factoryRemotePrSearchString,
  isFactoryBotAuthor,
  normalizeFactoryPrImportPolicy,
  normalizeGithubMergeableState,
  parseFactoryRemotePrQuery,
  type FactoryRemotePrAuthorFilter, type FactoryRemotePrSearchResult, type FactoryRemotePrSearchRow,
  type FactoryRemotePullRequest,
  type FactoryBranchSelection, type FactoryChangeSummary, type FactoryEvidenceSnapshot, type FactoryLocalPullRequestState,
  type FactoryProjectProjection, type FactoryProjectPullRequest, type FactoryProjectReadRequest, type FactoryPullRequestActivity,
  type FactoryReceiptProjection, type FactoryReceiptStatus,
} from "@pwragent/shared/factory-projection";
import type { FactoryPrImportPolicy } from "@pwragent/shared/factory-autopilot";
import { classifyFactoryRollback } from "@pwragent/shared/factory-proof";
import { parseFactoryWorkItem, type FactoryWorkItem } from "@pwragent/shared/factory-work-item";
import { isGitObjectId } from "@pwragent/shared/git-object-id";
import { isGitLaunchCircuitOpenError } from "../git-info/git-launch-circuit-breaker";
import type { ForgeCiClient } from "../pr-status/forge-ci-client";
import type { GitHubRepoRef } from "../pr-status/git-remote";
import { repositoryKey } from "../pr-status/forge-tool-contract";
import { hasWorkflowRunsStillRunning } from "../pr-status/pr-derivations";
import { isFactoryBranchName, isFactoryIntegrationRef, readFactoryBranch } from "./factory-branch-evidence";

const HOST = "github.com";
const CHECK_LIMIT = 64;
const REVIEW_LIMIT = 8;
const STATUS_MAX_AGE_MS = 60_000;
const FILE_LIMIT = 100;
export const FACTORY_REPOSITORY_CACHE_LIMIT = 256;

const ROW = "number createdAt title state isDraft headRefName baseRefName headRepository { id } headRefOid baseRefOid baseRef { target { oid } }";
// Read with the list so every row has a lane and safety/policy signals before it is opened.
const ACTIVITY = `author { __typename login } mergeable mergeStateStatus updatedAt additions deletions changedFiles reviewDecision body
        files(first: ${FILE_LIMIT}) { pageInfo { hasNextPage } nodes { path additions deletions } }
        commits(last: 1) { totalCount nodes { commit { oid statusCheckRollup { state } } } }`;
/** Linked-thread and explicitly imported PRs read by number when they fall off the newest-open page. */
export const FACTORY_PINNED_PR_LIMIT = 10;
/** Open remote PRs a projection lists for the browse sheet. */
const REMOTE_PR_LIST_LIMIT = 50;

const SELECTED = `selected: pullRequest(number: $number) {
      ${ROW}
      mergeable mergeStateStatus mergeCommit { oid }
      additions deletions changedFiles body reviewDecision
      files(first: ${FILE_LIMIT}) { pageInfo { hasNextPage } nodes { path additions deletions } }
      commits(last: 1) { totalCount nodes { commit {
        checkSuites(first: ${CHECK_LIMIT}) { pageInfo { hasNextPage } nodes { status workflowRun { id } } }
        oid statusCheckRollup {
          state contexts(first: ${CHECK_LIMIT}) {
            pageInfo { hasNextPage }
            nodes {
              ... on CheckRun { name status conclusion detailsUrl }
              ... on StatusContext { context state targetUrl }
            }
          }
        }
      } } }
      reviews: latestOpinionatedReviews(last: ${REVIEW_LIMIT}, writersOnly: true) {
        pageInfo { hasPreviousPage }
        nodes { id state url author { login } commit { oid } }
      }
    }`;

function pinnedAlias(number: number) {
  return `pinned${number}`;
}

/**
 * One request reads the newest open page, the viewer's own open PRs (so a busy
 * repository cannot push them off page one), and up to
 * FACTORY_PINNED_PR_LIMIT linked or imported PRs by number. Pinned numbers are
 * validated integers, never operator text.
 */
function projectQuery(selection: boolean, pinned: readonly number[]) {
  const variables = `$owner: String!, $name: String!, $limit: Int!, $viewerQuery: String!${selection ? ", $number: Int!" : ""}`;
  const pinnedFields = pinned.map((number) => `${pinnedAlias(number)}: pullRequest(number: ${number}) { ${ROW} ${ACTIVITY} }`).join("\n    ");
  return `query FactoryProject(${variables}) {
  viewer { login }
  viewerPullRequests: search(query: $viewerQuery, type: ISSUE, first: $limit) {
    nodes { ... on PullRequest { ${ROW} ${ACTIVITY} } }
  }
  repository(owner: $owner, name: $name) {
    id nameWithOwner createdAt
    ${selection ? SELECTED : ""}
    ${pinnedFields}
    pullRequests(first: $limit, states: [OPEN], orderBy: {field: CREATED_AT, direction: DESC}) {
      nodes { ${ROW} ${ACTIVITY} }
      pageInfo { hasNextPage }
    }
  }
}`;
}

export function factoryViewerPullRequestsQuery(remote: { owner: string; repo: string }) {
  return `repo:${remote.owner}/${remote.repo} is:pr is:open author:@me sort:created-desc`;
}

const REMOTE_ROW = "number createdAt updatedAt title state isDraft headRefName baseRefName headRepository { id } headRefOid baseRefOid author { __typename login }";

type RecordValue = Record<string, unknown>;
type ProjectResolver = (key: string) => Promise<{ path: string; origin?: GitHubRepoRef; remoteOnly?: boolean } | undefined>;
type CachedStatus = {
  pr: Pick<
    PrSummary,
    "headSha" | "baseSha" | "checkState" | "lifecycleState" | "reviewState" | "title" | "checksAllSkipped" | "createdAt"
    | "mergedAt" | "closedAt" | "headRefName" | "baseRefName" | "commitCount" | "labels"
    | "mergeState" | "mergeQueue" | "checksStillRunning"
  >;
  fetchedAt: number;
};

interface FactoryEvidencePorts {
  resolveProject: ProjectResolver;
  forgeCache: FactoryForgeCache;
  github: ForgeCiClient["requestGithub"];
  liveStatus?: (key: string) => CachedStatus | undefined;
  cachedStatuses: (keys: readonly string[]) => ReadonlyMap<string, CachedStatus | undefined>
    | Promise<ReadonlyMap<string, CachedStatus | undefined>>;
  readLocalPrStates?: (
    repository: { host: "github.com"; owner: string; name: string },
    pullRequests: readonly { number: number; headOid?: string; baseOid?: string }[],
    now: number,
    project: { projectKey: string; path: string; waitForReviewCoverage: boolean },
  ) => ReadonlyMap<number, FactoryLocalPullRequestState> | Promise<ReadonlyMap<number, FactoryLocalPullRequestState>>;
  readReview: (id: string) => ThreadReview | undefined;
  /** The project's profile-local PR import policy. Absent means `linked`. */
  prImportPolicy?: (projectKey: string) => FactoryPrImportPolicy | undefined;
  /** PR numbers the operator explicitly imported for this project and `owner/name` repository. */
  importedPullRequestNumbers?: (projectKey: string, repository: string) => Iterable<number>;
  /** Additional pinned PR numbers (for example sibling checkouts sharing this repository in a batch read). */
  extraPinnedNumbers?: (repository: string) => Iterable<number>;
  /** PR numbers attached to PwrAgent threads for this repository, read by number when off page one. */
  linkedPullRequestNumbers?: (repositoryKey: string) => Iterable<number> | Promise<Iterable<number>>;
  now?: () => number;
}

function record(value: unknown): RecordValue {
  return value && typeof value === "object" && !Array.isArray(value) ? value as RecordValue : {};
}

function text(value: unknown, length: number): string | undefined {
  return typeof value === "string" && value.length > 0 && value.length <= length && !/[\u0000-\u001f\u007f]/.test(value) ? value : undefined;
}

function oid(value: unknown): string | undefined {
  const normalized = typeof value === "string" ? value.toLowerCase() : "";
  return isGitObjectId(normalized) && !/^0+$/.test(normalized) ? normalized : undefined;
}

function positiveInt(value: unknown, max: number): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 && value <= max;
}

function requestError(): never {
  throw new Error("Select a registered first-party project and repository. For PR evidence, supply its repository ID and PR number.");
}

function assessment(value: unknown) {
  if (value === undefined) return undefined;
  const summary = record(value);
  const outcome = typeof summary.outcome === "string" ? summary.outcome.trim() : "";
  const change = typeof summary.change === "string" ? summary.change.trim() : "";
  if (!outcome || !change || outcome.length > 4096 || change.length > 4096) requestError();
  return { outcome, change };
}

type SelectedBranch = FactoryBranchSelection & { workItem: FactoryWorkItem };

export function readFactoryBranchSelection(value: unknown): SelectedBranch | undefined {
  if (value === undefined) return undefined;
  const branchSelection = record(value);
  const workItem = parseFactoryWorkItem(branchSelection);
  const branch = text(branchSelection.branch, 255);
  const baseRef = text(branchSelection.baseRef, 255);
  if (!branch || !isFactoryBranchName(branch) || !baseRef || !isFactoryIntegrationRef(baseRef)) requestError();
  const worktree = text(branchSelection.worktree, 4096);
  if (branchSelection.worktree !== undefined && (!worktree || !path.isAbsolute(worktree))) requestError();
  const rawIds = branchSelection.reviewIds ?? [];
  if (!Array.isArray(rawIds) || rawIds.length > REVIEW_LIMIT) requestError();
  const reviewIds = [...new Set(rawIds.map((id) => text(id, 256) ?? requestError()))].sort();
  return { workItem, branch, baseRef, worktree, reviewIds, assessment: assessment(branchSelection.assessment) };
}

function readRequest(value: unknown): FactoryProjectReadRequest & { candidate?: SelectedBranch } {
  const input = record(value);
  const projectKey = text(input.projectKey, 4096);
  const repository = text(input.repository, 100);
  const limit = input.limit ?? FACTORY_PROJECT_PAGE_LIMIT;
  if (!isFactoryProjectKey(projectKey) || !repository || !/^[a-z0-9_.-]+$/i.test(repository)
    || !positiveInt(limit, FACTORY_PROJECT_PAGE_LIMIT)
    || (input.refresh !== undefined && typeof input.refresh !== "boolean")
    || (input.waitForReviewCoverage !== undefined && typeof input.waitForReviewCoverage !== "boolean")) requestError();
  const refresh = input.refresh === true;
  const waitForReviewCoverage = input.waitForReviewCoverage !== false;
  const candidate = readFactoryBranchSelection(input.candidate);
  if (input.selection === undefined) {
    return { projectKey, repository, limit, refresh, waitForReviewCoverage, candidate };
  }
  const selection = record(input.selection);
  const repositoryId = text(selection.repositoryId, 256);
  const number = selection.number;
  if (!repositoryId || !positiveInt(number, 2_147_483_647)) requestError();
  const rawChecks = selection.requiredChecks ?? [];
  if (!Array.isArray(rawChecks) || rawChecks.length > CHECK_LIMIT) requestError();
  const requiredChecks = rawChecks.map((value) => text(value, 256) ?? requestError());
  const pair = record(selection.expected);
  const headOid = oid(pair.headOid);
  const baseOid = oid(pair.baseOid);
  if (selection.expected !== undefined && (!headOid || !baseOid || headOid.length !== baseOid.length)) requestError();
  const expected = headOid && baseOid ? { headOid, baseOid } : undefined;
  return { projectKey, repository, limit, refresh, waitForReviewCoverage, candidate, selection: {
    repositoryId, number, expected, requiredChecks: [...new Set(requiredChecks)], assessment: assessment(selection.assessment),
  } };
}

function prRow(node: RecordValue, repository: FactoryProjectProjection["repository"]): FactoryProjectPullRequest {
  const { number, state } = node;
  if (!positiveInt(number, 2_147_483_647) || (state !== "OPEN" && state !== "CLOSED" && state !== "MERGED")) {
    throw new Error("GitHub returned an invalid pull request.");
  }
  const firstParty = record(node.headRepository).id === repository.id;
  const headOid = oid(node.headRefOid);
  // GitHub can retain the PR's recorded base after its target branch advances.
  const baseOid = state === "OPEN" ? oid(record(record(node.baseRef).target).oid) : oid(node.baseRefOid);
  const revision = headOid && baseOid && headOid.length === baseOid.length ? { headOid, baseOid } : null;
  const headRefName = text(node.headRefName, 256);
  const baseRefName = text(node.baseRefName, 256);
  const createdAt = githubTimestamp(node.createdAt);
  return {
    number, title: typeof node.title === "string" ? node.title.slice(0, 300) : "",
    lifecycle: state === "OPEN" ? "open" : state === "CLOSED" ? "closed" : "merged",
    url: `https://${HOST}/${repository.owner}/${repository.name}/pull/${number}`,
    draft: node.isDraft === true,
    firstParty, revision: firstParty ? revision : undefined,
    ...(headRefName ? { headRefName } : {}),
    ...(baseRefName ? { baseRefName } : {}),
    ...(createdAt !== undefined ? { createdAt } : {}),
  };
}

function count(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

const ROLLUP: Record<string, FactoryPullRequestActivity["checks"]> = {
  SUCCESS: "passed", FAILURE: "failed", ERROR: "failed", PENDING: "pending", EXPECTED: "pending",
};
const REVIEW_DECISION: Record<string, FactoryPullRequestActivity["review"]> = {
  APPROVED: "approved", CHANGES_REQUESTED: "changes_requested", REVIEW_REQUIRED: "review_required",
};

function inventoryRow(node: RecordValue, repository: FactoryProjectProjection["repository"]): FactoryProjectPullRequest {
  const row = prRow(node, repository);
  const author = text(record(node.author).login, 100);
  const updatedAt = typeof node.updatedAt === "string" ? Date.parse(node.updatedAt) : Number.NaN;
  const additions = count(node.additions);
  const deletions = count(node.deletions);
  const files = count(node.changedFiles);
  const commitsRecord = record(node.commits);
  const commits = commitsRecord.nodes;
  const commitCount = count(commitsRecord.totalCount);
  const commit = Array.isArray(commits) && commits.length === 1 ? record(record(commits[0]).commit) : undefined;
  const headOid = oid(node.headRefOid);
  // A rollup reported for another commit says nothing about this head.
  const checks = !commit || !headOid || oid(commit.oid) !== headOid ? undefined
    : commit.statusCheckRollup === null ? "absent" : ROLLUP[String(record(commit.statusCheckRollup).state)];
  const review = REVIEW_DECISION[String(node.reviewDecision)];
  const filesPage = record(node.files);
  const changedFiles: string[] | undefined = Array.isArray(filesPage.nodes) ? [] : undefined;
  const fileStats: FactoryChangeSummary["files"] = [];
  if (changedFiles && Array.isArray(filesPage.nodes)) {
    for (const raw of filesPage.nodes.slice(0, FILE_LIMIT)) {
      const file = record(raw);
      const path = text(file.path, 4096);
      if (!path) continue;
      changedFiles.push(path);
      const added = count(file.additions);
      const removed = count(file.deletions);
      if (added !== undefined && removed !== undefined) fileStats.push({ path, additions: added, deletions: removed });
    }
  }
  const changedFilesTruncated = changedFiles !== undefined
    ? (record(filesPage.pageInfo).hasNextPage !== false || (files !== undefined && changedFiles.length !== files)
      || changedFiles.length !== (filesPage.nodes as unknown[]).length)
    : undefined;
  const rawBody = typeof node.body === "string" ? node.body.slice(0, 65_536) : undefined;
  const rollbackKind = changedFiles !== undefined || rawBody !== undefined
    ? classifyFactoryRollback({ changedFiles: changedFiles ?? [], body: rawBody }).kind
    : undefined;
  const activity: FactoryPullRequestActivity = {
    isBot: isFactoryBotAuthor(author, record(node.author).__typename === "Bot"),
    ...(node.mergeable !== undefined || node.mergeStateStatus !== undefined
      ? { mergeable: normalizeGithubMergeableState(node.mergeable, node.mergeStateStatus) } : {}),
    ...(changedFiles ? { files: fileStats } : {}),
    ...(author ? { author } : {}),
    ...(Number.isFinite(updatedAt) ? { updatedAt } : {}),
    ...(additions !== undefined && deletions !== undefined && files !== undefined ? { size: { additions, deletions, files } } : {}),
    ...(checks ? { checks } : {}),
    ...(review ? { review } : {}),
    ...(changedFiles !== undefined ? { changedFiles } : {}),
    ...(changedFilesTruncated ? { changedFilesTruncated } : {}),
    ...(rollbackKind ? { rollbackKind } : {}),
  };
  return {
    ...row,
    ...(commitCount !== undefined ? { commitCount } : {}),
    activity,
  };
}

const VISUAL_PROOF = /!\[[^\]]*\]\(\S+\)|<(?:img|video)\s|https:\/\/github\.com\/user-attachments\/assets\/|https:\/\/(?!github\.com\/[^/\s]+\/[^/\s]+\/(?:blob|tree)\/)\S+\.(?:png|jpe?g|gif|webp|mp4|mov|webm)\b/i;

/**
 * The PR body shows an image or a recording: a Markdown image, an img or video
 * tag, or a linked image or video. A link to a file in a repository is not one.
 */
export function hasVisualProof(body: unknown): boolean {
  return typeof body === "string" && VISUAL_PROOF.test(body.slice(0, 65_536));
}

function changeSummary(node: RecordValue): FactoryChangeSummary | undefined {
  const page = record(node.files);
  if (!Array.isArray(page.nodes)) return undefined;
  const files = page.nodes.slice(0, FILE_LIMIT).flatMap((raw) => {
    const file = record(raw);
    const filePath = text(file.path, 4096);
    const additions = count(file.additions);
    const deletions = count(file.deletions);
    return filePath && additions !== undefined && deletions !== undefined ? [{ path: filePath, additions, deletions }] : [];
  });
  const changedFiles = count(node.changedFiles) ?? files.length;
  const rawBody = typeof node.body === "string" ? node.body.trim() : "";
  return {
    files,
    truncated: record(page.pageInfo).hasNextPage !== false || files.length < changedFiles,
    additions: count(node.additions) ?? files.reduce((sum, file) => sum + file.additions, 0),
    deletions: count(node.deletions) ?? files.reduce((sum, file) => sum + file.deletions, 0),
    changedFiles,
    visualProof: hasVisualProof(node.body),
    ...(rawBody ? { body: rawBody.slice(0, 2048) } : {}),
  };
}

function safeReference(value: unknown, fallback: string, reviewLink = false): string {
  if (!text(value, 1024)) return fallback;
  try {
    const url = new URL(String(value));
    if (url.protocol === "https:" && url.origin === `https://${HOST}` && (reviewLink || (!url.username && !url.password))) {
      const location = url.origin + url.pathname;
      const fragment = reviewLink && location.toLowerCase() === fallback.toLowerCase()
        && /^#pullrequestreview-[1-9][0-9]*$/.test(url.hash) ? url.hash : "";
      return location + fragment;
    }
  } catch { /* Keep the canonical GitHub link. */ }
  return fallback;
}

function checkStatus(node: RecordValue): FactoryReceiptStatus {
  const status = node.status ?? node.state;
  if (status === "QUEUED" || status === "IN_PROGRESS" || status === "PENDING" || status === "EXPECTED"
    || status === "REQUESTED" || status === "WAITING") return "pending";
  const conclusion = status === "COMPLETED" ? node.conclusion : node.state;
  if (conclusion === "SUCCESS") return "current";
  if (["FAILURE", "ERROR", "TIMED_OUT", "ACTION_REQUIRED", "STARTUP_FAILURE"].includes(String(conclusion))) return "failed";
  return "inconclusive";
}

function checkObservations(node: RecordValue, headOid: string, url: string) {
  const commits = record(node.commits).nodes;
  const commit = Array.isArray(commits) && commits.length === 1 ? record(record(commits[0]).commit) : {};
  const matching = oid(commit.oid) === headOid;
  const rollup = matching ? record(commit.statusCheckRollup) : {};
  const suites = matching ? record(commit.checkSuites) : {};
  const suiteNodes = Array.isArray(suites.nodes) ? suites.nodes : [];
  const workflowsPending = hasWorkflowRunsStillRunning(suiteNodes.slice(0, CHECK_LIMIT).map((raw) => {
    const suite = record(raw);
    return { status: text(suite.status, 32), workflowRun: suite.workflowRun ? { id: text(record(suite.workflowRun).id, 256) } : null };
  }));
  const contexts = record(rollup.contexts);
  const truncated = record(contexts.pageInfo).hasNextPage !== false;
  const nodes = Array.isArray(contexts.nodes) ? contexts.nodes : [];
  const fallback = `${url}/commits/${headOid}`;
  const checks: FactoryReceiptProjection[] = nodes.slice(0, CHECK_LIMIT).flatMap((raw) => {
    const check = record(raw);
    const name = text(check.name ?? check.context, 256);
    return name ? [{
      kind: "test", source: "github", name, status: checkStatus(check), headOid,
      reference: safeReference(check.detailsUrl ?? check.targetUrl, fallback),
    }] : [];
  });
  const checkContextsComplete = !truncated && Array.isArray(contexts.nodes)
    && nodes.length <= CHECK_LIMIT && checks.length === nodes.length;
  return {
    checks, workflowsPending, checkContextsComplete, checksTruncated: !checkContextsComplete
      || !Array.isArray(suites.nodes) || suiteNodes.length > CHECK_LIMIT || record(suites.pageInfo).hasNextPage !== false,
    checkRollup: text(rollup.state, 32),
  };
}

function reviewObservations(node: RecordValue, headOid: string, url: string) {
  const page = record(node.reviews);
  const nodes = Array.isArray(page.nodes) ? page.nodes : [];
  const reviews: FactoryReceiptProjection[] = nodes.slice(0, REVIEW_LIMIT).flatMap((raw) => {
    const review = record(raw);
    const id = text(review.id, 256);
    const reviewed = oid(record(review.commit).oid);
    if (!id || !reviewed || (review.state !== "APPROVED" && review.state !== "CHANGES_REQUESTED")) return [];
    return [{
      kind: "review", source: "github", name: id, headOid: reviewed, reference: safeReference(review.url, url, true),
      actor: text(record(review.author).login, 100),
      status: reviewed !== headOid ? "stale_head"
        : review.state === "CHANGES_REQUESTED" ? "failed" : "inconclusive",
    }];
  });
  const reviewCoverage: FactoryEvidenceSnapshot["reviewCoverage"] = Array.isArray(page.nodes)
    && record(page.pageInfo).hasPreviousPage === false && reviews.length === nodes.length ? "complete" : "incomplete";
  return { reviews, reviewCoverage };
}

function cacheReceipt(cached: CachedStatus | undefined, revision: { headOid: string; baseOid: string }, now: number, rollup?: string): FactoryReceiptProjection {
  const headOid = oid(cached?.pr.headSha);
  const baseOid = oid(cached?.pr.baseSha);
  const receipt = { kind: "other", source: "owner_pr_status", name: "Owner PR status", headOid, baseOid } as const;
  if (!cached) return { ...receipt, status: "absent" };
  if (headOid && headOid !== revision.headOid) return { ...receipt, status: "stale_head" };
  if (baseOid && baseOid !== revision.baseOid) return { ...receipt, status: "stale_base" };
  if (!headOid || !baseOid || !Number.isFinite(cached.fetchedAt) || cached.fetchedAt <= 0
    || cached.fetchedAt > now || now - cached.fetchedAt > STATUS_MAX_AGE_MS) return { ...receipt, status: "stale" };
  const state = cached.pr.checkState;
  const conflict = (state === "failing" && rollup === "SUCCESS")
    || (state === "passing" && (rollup === "FAILURE" || rollup === "ERROR"));
  return { ...receipt, status: conflict ? "conflict" : "current" };
}

type Repository = FactoryProjectProjection["repository"] & { id: string };
type Selection = NonNullable<FactoryProjectReadRequest["selection"]>;
type InventoryRow = ReturnType<typeof readInventoryRow>;

function githubTimestamp(value: unknown): number | undefined {
  const time = typeof value === "string" ? Date.parse(value) : Number.NaN;
  return Number.isFinite(time) ? time : undefined;
}

function readInventoryRow(node: RecordValue, repository: Repository) {
  return { pr: inventoryRow(node, repository), head: oid(node.headRefOid), createdAt: githubTimestamp(node.createdAt) };
}

const noChecks = { checks: [], checkContextsComplete: false, checksTruncated: false, checkRollup: undefined };
const noReviews = { reviews: [], reviewCoverage: "unobserved" as const };

function readDetail(node: RecordValue, repository: Repository, selection: Selection) {
  const row = readInventoryRow(node, repository);
  const { pr } = row;
  if (pr.number !== selection.number) throw new Error("GitHub returned a different PR than requested.");
  return {
    row, headRef: text(node.headRefName, 256), baseRef: text(node.baseRefName, 256),
    checks: pr.revision ? checkObservations(node, pr.revision.headOid, pr.url) : noChecks,
    reviews: pr.revision ? reviewObservations(node, pr.revision.headOid, pr.url) : noReviews,
    change: pr.firstParty && pr.revision ? changeSummary(node) : undefined,
    mergeCommitOid: pr.firstParty && pr.lifecycle === "merged" ? oid(record(node.mergeCommit).oid) : undefined,
  };
}

type Detail = {
  value: ReturnType<typeof readDetail> | null;
  observedAt: number;
  sampledAt: number;
  listed?: InventoryRow;
};
type Inventory = {
  repository: Repository;
  viewerLogin?: string;
  rows: InventoryRow[];
  /** Viewer-authored and pinned PRs that were not on the newest-open page. */
  extraRows?: InventoryRow[];
  /** Pinned PR numbers already queried during this observation (including confirmed NOT_FOUND). */
  queriedPinned?: ReadonlySet<number>;
  truncated: boolean;
  observedAt: number;
  sampledAt: number;
  createdAt?: number;
};
type Observation = { inventory: Inventory; detail?: Detail };
type CachedDetail = Detail & { order: number; checksInvalidated?: true };
type RepositoryCache = { invalidated?: boolean; inventory: Inventory; order: number; details: Map<number, CachedDetail> };

function putBounded<K, V>(map: Map<K, V>, key: K, value: V, capacity: number) {
  map.delete(key);
  map.set(key, value);
  if (map.size > capacity) map.delete(map.keys().next().value!);
}

function mergePinnedInventory(
  newer: Inventory,
  older: Inventory | undefined,
  olderInvalidated?: boolean,
): Inventory {
  if (!older || olderInvalidated || !older.queriedPinned?.size) return newer;
  const newerNumbers = new Set(inventoryRows(newer).map(({ pr }) => pr.number));
  const mergedQueried = new Set<number>(newer.queriedPinned ?? []);
  const carriedExtra: InventoryRow[] = [];
  const olderExtraByNumber = new Map((older.extraRows ?? []).map((row) => [row.pr.number, row]));
  for (const number of older.queriedPinned) {
    if (mergedQueried.has(number) || newerNumbers.has(number)) continue;
    mergedQueried.add(number);
    const row = olderExtraByNumber.get(number);
    if (row) carriedExtra.push(row);
  }
  if (carriedExtra.length === 0 && mergedQueried.size === (newer.queriedPinned?.size ?? 0)) {
    return newer;
  }
  const extraRows = [...(newer.extraRows ?? []), ...carriedExtra].slice(0, FACTORY_PROJECT_PAGE_LIMIT);
  const keptNumbers = new Set(extraRows.map(({ pr }) => pr.number));
  const boundedQueried = new Set<number>();
  for (const number of mergedQueried) {
    if (boundedQueried.size >= FACTORY_PROJECT_PAGE_LIMIT) break;
    if (keptNumbers.has(number) || !olderExtraByNumber.has(number) || newer.queriedPinned?.has(number)) {
      boundedQueried.add(number);
    }
  }
  return {
    ...newer,
    ...(extraRows.length > 0 ? { extraRows } : {}),
    queriedPinned: boundedQueried,
  };
}

/** Provider observations shared by Factory windows and operator reads for this owner. */
export class FactoryForgeCache {
  private readonly repositories = new Map<string, RepositoryCache>();
  private readonly pending = new Map<string, Map<string, Promise<RepositoryCache>>>();
  private readonly capacity: number;
  private order = 0;

  constructor(capacity = FACTORY_REPOSITORY_CACHE_LIMIT) {
    this.capacity = capacity;
  }

  invalidatePullRequest(origin: GitHubRepoRef, number: number) {
    const key = repositoryKey({ ...origin, provider: "github" });
    const entry = this.repositories.get(key);
    if (entry) {
      entry.invalidated = true;
      entry.details.delete(number);
    }
    this.pending.delete(key);
  }

  get(key: string) {
    const entry = this.repositories.get(key);
    if (entry) putBounded(this.repositories, key, entry, this.capacity);
    return entry;
  }

  fetch(
    key: string,
    selection: Selection | undefined,
    guarded: boolean,
    load: () => Promise<Observation>,
    pinned?: readonly number[],
  ): Promise<RepositoryCache> {
    const requestKey = pinned?.length
      ? JSON.stringify([key, selection?.repositoryId, selection?.number, guarded, pinned])
      : JSON.stringify([key, selection?.repositoryId, selection?.number, guarded]);
    let requests = this.pending.get(key);
    if (!requests) {
      requests = new Map();
      this.pending.set(key, requests);
    }
    const pending = requests.get(requestKey);
    if (pending) return pending;
    const order = ++this.order;
    const request: Promise<RepositoryCache> = load().then(({ inventory, detail }) => {
      if (this.pending.get(key) !== requests) throw new Error("Factory observation invalidated by a pull request action. Refresh the project.");
      const current = this.repositories.get(key);
      const sameRepository = current?.inventory.repository.id === inventory.repository.id;
      if (current && !sameRepository && current.order > order) return current;
      const details = current && sameRepository ? current.details : new Map<number, CachedDetail>();
      const entry = current && sameRepository && current.order > order
        ? {
          ...current,
          inventory: mergePinnedInventory(current.inventory, inventory, false),
          details,
        }
        : {
          inventory: sameRepository
            ? mergePinnedInventory(inventory, current?.inventory, current?.invalidated)
            : inventory,
          order,
          details,
        };
      // Latch changes as pages arrive, even when nobody has the drawer open.
      for (const row of inventoryRows(entry.inventory)) {
        const cached = details.get(row.pr.number);
        if (cached && entry.order > cached.order) invalidateChecks(cached, row.head, row.pr.activity?.checks);
      }
      if (selection && detail && (entry.details.get(selection.number)?.order ?? 0) <= order) {
        const cached: CachedDetail = { ...detail, order };
        const listed = entry.order > order && inventoryRows(entry.inventory).find(({ pr }) => pr.number === selection.number);
        // A newer page can have observed a rerun while this detail was in flight.
        if (listed && listed.head && listed.head === cached.value?.row.head) cached.checksInvalidated = true;
        putBounded(entry.details, selection.number, cached, FACTORY_PROJECT_PAGE_LIMIT);
      }
      putBounded(this.repositories, key, entry, this.capacity);
      return entry;
    }).finally(() => {
      requests.delete(requestKey);
      if (!requests.size && this.pending.get(key) === requests) this.pending.delete(key);
    });
    requests.set(requestKey, request);
    return request;
  }
}

function repositoryError(): never {
  throw new Error("The selected project repository could not be confirmed by GitHub.");
}

function remotePullRequest(
  pr: FactoryProjectPullRequest,
  category: FactoryRemotePullRequest["category"],
): FactoryRemotePullRequest {
  return {
    number: pr.number,
    title: pr.title,
    url: pr.url,
    draft: pr.draft,
    category,
    ...(pr.activity?.author ? { author: pr.activity.author } : {}),
    ...(category === "bot" ? { isBot: true } : {}),
    ...(pr.headRefName ? { headRefName: pr.headRefName } : {}),
    ...(pr.createdAt !== undefined ? { createdAt: pr.createdAt } : {}),
    ...(pr.activity?.updatedAt !== undefined ? { updatedAt: pr.activity.updatedAt } : {}),
  };
}

function inventoryRows(inventory: Inventory): InventoryRow[] {
  return inventory.extraRows?.length ? [...inventory.rows, ...inventory.extraRows] : inventory.rows;
}

/** Linked and imported PR numbers to read by number, bounded and validated. */
async function pinnedNumbers(ports: FactoryEvidencePorts, projectKey: string, repository: string): Promise<number[]> {
  const pinned = new Set<number>();
  const add = (numbers: Iterable<number> | undefined) => {
    for (const number of numbers ?? []) {
      if (pinned.size >= FACTORY_PINNED_PR_LIMIT) return;
      if (positiveInt(number, 2_147_483_647)) pinned.add(number);
    }
  };
  // Explicit imports come first: an operator chose them, and nothing else lists them.
  add(ports.importedPullRequestNumbers?.(projectKey, repository));
  add(ports.extraPinnedNumbers?.(repository));
  add(await ports.linkedPullRequestNumbers?.(`${HOST}/${repository}`.toLowerCase()));
  return [...pinned].sort((a, b) => b - a);
}

async function observeGithub(
  ports: FactoryEvidencePorts, remote: GitHubRepoRef, selection: Selection | undefined, now: () => number,
  pinned: readonly number[] = [],
): Promise<Observation> {
  const sampledAt = now();
  const response = record(await ports.github({ ...remote, provider: "github" }, {
    path: "", graphql: true, accept: "application/vnd.github.merge-info-preview+json",
    allowMissingSelectedPullRequest: selection !== undefined,
    ...(pinned.length > 0 ? { allowMissingPullRequestAliases: pinned.map(pinnedAlias) } : {}),
    body: {
      query: projectQuery(selection !== undefined, pinned),
      variables: {
        owner: remote.owner,
        name: remote.repo,
        limit: FACTORY_PROJECT_PAGE_LIMIT,
        viewerQuery: factoryViewerPullRequestsQuery(remote),
        ...(selection ? { number: selection.number } : {}),
      },
    },
  }));
  const responseData = record(response.data);
  const viewerLogin = text(record(responseData.viewer).login, 100);
  const data = record(responseData.repository);
  const id = text(data.id, 256);
  const fullName = text(data.nameWithOwner, 101 + remote.owner.length);
  const name = fullName?.split("/")[1];
  if ((Array.isArray(response.errors) && response.errors.length > 0)
    || !id || !name || fullName?.toLowerCase() !== `${remote.owner}/${remote.repo}`.toLowerCase()
    || (selection && id !== selection.repositoryId)) repositoryError();

  const repository = {
    host: HOST,
    id,
    owner: remote.owner,
    name,
    repositoryKey: `${HOST}/${remote.owner}/${name}`.toLowerCase(),
  } as const;
  const observedAt = now();
  const page = record(data.pullRequests);
  const morePullRequests = record(page.pageInfo).hasNextPage;
  if (!Array.isArray(page.nodes) || (selection && data.selected === null && typeof morePullRequests !== "boolean")) {
    throw new Error("GitHub returned an invalid project PR list.");
  }
  const rows = page.nodes.slice(0, FACTORY_PROJECT_PAGE_LIMIT).map((node) => readInventoryRow(record(node), repository));
  const seen = new Set(rows.map(({ pr }) => pr.number));
  const extraRows: InventoryRow[] = [];
  const addExtra = (node: unknown) => {
    const value = record(node);
    if (!positiveInt(value.number, 2_147_483_647) || seen.has(value.number)) return;
    const row = readInventoryRow(value, repository);
    seen.add(row.pr.number);
    extraRows.push(row);
  };
  // The viewer's own open PRs, scoped to this repository by the search string.
  const viewerNodes = record(responseData.viewerPullRequests).nodes;
  if (Array.isArray(viewerNodes)) {
    for (const node of viewerNodes.slice(0, FACTORY_PROJECT_PAGE_LIMIT)) addExtra(node);
  }
  for (const number of pinned) {
    const node = data[pinnedAlias(number)];
    if (node && typeof node === "object" && record(node).number === number) addExtra(node);
  }
  return {
    inventory: {
      repository,
      ...(viewerLogin ? { viewerLogin } : {}),
      observedAt,
      sampledAt,
      createdAt: githubTimestamp(data.createdAt),
      rows,
      ...(extraRows.length > 0 ? { extraRows } : {}),
      ...(pinned.length > 0 ? { queriedPinned: new Set(pinned) } : {}),
      truncated: morePullRequests !== false || page.nodes.length > FACTORY_PROJECT_PAGE_LIMIT,
    },
    detail: selection ? {
      observedAt, sampledAt,
      value: data.selected === null ? null : readDetail(record(data.selected), repository, selection),
      listed: [...rows, ...extraRows].find(({ pr }) => pr.number === selection.number),
    } : undefined,
  };
}

function statusKey(repository: Repository, number: number) {
  return buildPullRequestStatusKey({ provider: HOST, org: repository.owner, repo: repository.name, number });
}

/** The slug can outlive a repository. A status must fit the verified repository's lifetime. */
function scopedStatus(inventory: Inventory, row: InventoryRow | undefined, status: CachedStatus | undefined) {
  if (!status || inventory.createdAt === undefined || status.fetchedAt < inventory.createdAt) return undefined;
  const prCreatedAt = status.pr.createdAt;
  if (prCreatedAt !== undefined && (prCreatedAt < inventory.createdAt
    || (row?.createdAt !== undefined && prCreatedAt !== row.createdAt))) return undefined;
  if (row?.createdAt !== undefined && status.fetchedAt < row.createdAt) return undefined;
  return status;
}

function currentStatus(status: CachedStatus | undefined, sampledAt: number) {
  // A merge for this PR is irreversible. Other facts are ordered by their samples.
  return status?.pr.lifecycleState && (status.pr.lifecycleState === "merged" || status.fetchedAt > sampledAt)
    ? status : undefined;
}

function matchesRevision(expected: InventoryRow | undefined, known: CachedStatus | undefined, detail: Detail) {
  const head = oid(known?.pr.headSha) ?? expected?.head;
  const base = expected?.pr.revision?.baseOid;
  if (!detail.value) return expected?.head === detail.listed?.head && base === detail.listed?.pr.revision?.baseOid;
  const { row } = detail.value;
  return (!head || head === row.head)
    && (!expected?.head || expected.pr.firstParty === row.pr.firstParty)
    && (!base || !row.pr.firstParty || base === row.pr.revision?.baseOid)
    && (!known?.pr.lifecycleState || known.pr.lifecycleState === row.pr.lifecycle);
}

const OWNER_CHECKS = {
  passing: "passed", failing: "failed", pending: "pending", unknown: undefined,
} as const;

const MERGE_QUEUE_STATES = new Set<NonNullable<FactoryLocalPullRequestState["mergeQueueState"]>>([
  "queued", "group_checks_running", "merging", "unmergeable", "removed",
]);

function cachedMergeQueueState(
  status: CachedStatus | undefined,
): FactoryLocalPullRequestState["mergeQueueState"] | undefined {
  const state = status?.pr.mergeQueue?.state;
  return state && MERGE_QUEUE_STATES.has(state as NonNullable<FactoryLocalPullRequestState["mergeQueueState"]>)
    ? state as NonNullable<FactoryLocalPullRequestState["mergeQueueState"]>
    : undefined;
}

function canonicalizeRow({ pr, head }: InventoryRow, status: CachedStatus | undefined): FactoryProjectPullRequest {
  if (!status) return pr;
  const observed = status.pr;
  const statusHead = oid(observed.headSha);
  const headMoved = !!statusHead && statusHead !== head;
  const activity = pr.activity;
  const checks = observed.checkState && statusHead
    ? observed.checksAllSkipped ? undefined : OWNER_CHECKS[observed.checkState]
    : headMoved ? undefined : activity?.checks;
  // A newer registry status overrides an older inventory mergeability observation
  // for the same head (for example, a conflict that cleared or appeared since the page read).
  const observedMergeable = !headMoved && (observed.mergeState === "conflicting" || observed.mergeState === "mergeable")
    ? observed.mergeState
    : undefined;
  // The registry stores GitHub's recorded baseRefOid. Factory compares against
  // the live baseRef target, which can advance independently of that value.
  const base = pr.revision?.baseOid;
  const revision = !pr.firstParty ? undefined : !headMoved ? pr.revision
    : statusHead && base && statusHead.length === base.length ? { headOid: statusHead, baseOid: base } : null;
  const headRefName = observed.headRefName ?? pr.headRefName;
  const baseRefName = observed.baseRefName ?? pr.baseRefName;
  const createdAt = observed.createdAt ?? pr.createdAt;
  const mergedAt = observed.mergedAt ?? pr.mergedAt;
  const closedAt = observed.closedAt ?? pr.closedAt;
  const commitCount = observed.commitCount ?? (headMoved ? undefined : pr.commitCount);
  return {
    ...pr, revision, title: observed.title ?? pr.title,
    lifecycle: observed.lifecycleState ?? pr.lifecycle,
    draft: observed.reviewState ? observed.reviewState === "draft" : pr.draft,
    ...(headRefName ? { headRefName } : {}),
    ...(baseRefName ? { baseRefName } : {}),
    ...(createdAt !== undefined ? { createdAt } : {}),
    ...(mergedAt !== undefined ? { mergedAt } : {}),
    ...(closedAt !== undefined ? { closedAt } : {}),
    ...(commitCount !== undefined ? { commitCount } : {}),
    activity: {
      ...activity,
      checks,
      ...(observedMergeable ? { mergeable: observedMergeable } : {}),
      ...(headMoved ? { size: undefined, review: undefined, changedFiles: undefined, files: undefined, changedFilesTruncated: true, rollbackKind: undefined, mergeable: undefined } : {}),
    },
  };
}

function cachedEnrichmentForPr(
  pr: FactoryProjectPullRequest,
  effectiveHead: string | undefined,
  enrichment: CachedStatus | undefined,
  isNewerThanInventory: boolean,
): {
  prPatch?: Partial<Pick<FactoryProjectPullRequest, "headRefName" | "baseRefName" | "createdAt" | "commitCount">>;
  localPatch?: Pick<FactoryLocalPullRequestState, "mergeable" | "mergeQueueState" | "mergeQueue" | "checksStillRunning" | "labels">;
} {
  if (!enrichment || pr.lifecycle !== "open") return {};
  if (enrichment.pr.lifecycleState && enrichment.pr.lifecycleState !== "open") return {};
  const enrichmentHead = oid(enrichment.pr.headSha);
  if (!effectiveHead || !enrichmentHead || enrichmentHead !== effectiveHead) return {};

  const inventoryMergeable = pr.activity?.mergeable;
  const inventoryHasDefiniteMergeable = inventoryMergeable === "conflicting"
    || inventoryMergeable === "clean"
    || inventoryMergeable === "mergeable";
  // A cached mergeability older than the fresh inventory read fills gaps (absent or
  // recalculating "unknown") without overwriting a fresher definite GitHub verdict.
  const mergeable = isNewerThanInventory || !inventoryHasDefiniteMergeable
    ? enrichment.pr.mergeState
    : undefined;
  const mergeQueueState = cachedMergeQueueState(enrichment);
  const mergeQueue = enrichment.pr.mergeQueue;
  const checksStillRunning = enrichment.pr.checksStillRunning === true && pr.activity?.checks === "failed"
    ? true
    : undefined;
  const labels = enrichment.pr.labels?.length ? enrichment.pr.labels : undefined;

  const localPatch: Pick<FactoryLocalPullRequestState, "mergeable" | "mergeQueueState" | "mergeQueue" | "checksStillRunning" | "labels"> = {
    ...(mergeable ? { mergeable } : {}),
    ...(mergeQueueState ? { mergeQueueState } : {}),
    ...(mergeQueue ? { mergeQueue } : {}),
    ...(checksStillRunning ? { checksStillRunning } : {}),
    ...(labels ? { labels } : {}),
  };
  const prPatch: Partial<Pick<FactoryProjectPullRequest, "headRefName" | "baseRefName" | "createdAt" | "commitCount">> = {
    ...(!pr.headRefName && enrichment.pr.headRefName ? { headRefName: enrichment.pr.headRefName } : {}),
    ...(!pr.baseRefName && enrichment.pr.baseRefName ? { baseRefName: enrichment.pr.baseRefName } : {}),
    ...(pr.createdAt === undefined && enrichment.pr.createdAt !== undefined ? { createdAt: enrichment.pr.createdAt } : {}),
    ...(pr.commitCount === undefined && enrichment.pr.commitCount !== undefined ? { commitCount: enrichment.pr.commitCount } : {}),
  };
  return {
    ...(Object.keys(prPatch).length > 0 ? { prPatch } : {}),
    ...(Object.keys(localPatch).length > 0 ? { localPatch } : {}),
  };
}

function invalidateChecks(detail: CachedDetail, head: string | undefined, checks: FactoryPullRequestActivity["checks"]) {
  const original = detail.value?.row;
  if (original && head && head === original.head && checks !== original.pr.activity?.checks) detail.checksInvalidated = true;
}

function detailChecks(detail: CachedDetail, pr: FactoryProjectPullRequest, cache: FactoryReceiptProjection | undefined) {
  const value = detail.value!;
  if (!detail.checksInvalidated && (cache?.status === "conflict" || pr.activity?.checks === value.row.pr.activity?.checks)) {
    return value.checks;
  }
  // Keep the latest aggregate while withholding the superseded contexts.
  const rollup = pr.activity?.checks === "failed" ? "FAILURE" : pr.activity?.checks === "pending" ? "PENDING" : undefined;
  return { ...noChecks, checkRollup: rollup };
}

function registryStatus(
  inventory: Inventory, row: InventoryRow | undefined, sampledAt: number, status: CachedStatus | undefined,
) {
  return currentStatus(scopedStatus(inventory, row, status), sampledAt);
}

export const FACTORY_GIT_BUSY_MESSAGE = "Local Git is temporarily busy while loading Factory projects. Retry in a moment.";

export function rethrowFactoryGitThrottleError(error: unknown): never {
  if (isGitLaunchCircuitOpenError(error)) {
    throw new Error(FACTORY_GIT_BUSY_MESSAGE);
  }
  throw error;
}

export async function collectFactoryProject(value: unknown, ports: FactoryEvidencePorts): Promise<FactoryProjectProjection> {
  const {
    projectKey, repository: name, limit = FACTORY_PROJECT_PAGE_LIMIT, refresh,
    waitForReviewCoverage = true, selection, candidate: requestedBranch,
  } = readRequest(value);
  let project: Awaited<ReturnType<ProjectResolver>>;
  try {
    project = await ports.resolveProject(projectKey);
  } catch (error) {
    rethrowFactoryGitThrottleError(error);
  }
  const remote = project?.origin;
  if (!project || !remote || remote.host !== HOST || remote.owner.includes("/") || remote.repo.toLowerCase() !== name.toLowerCase()) requestError();
  const owner = remote.owner;
  const now = ports.now ?? Date.now;
  let branch: Awaited<ReturnType<typeof readFactoryBranch>> | undefined;
  if (requestedBranch) {
    if (project.remoteOnly || !project.path) requestError();
    try {
      branch = await readFactoryBranch(project.path, `${HOST}/${owner}/${remote.repo}`, requestedBranch, ports.readReview, now);
    } catch (error) {
      rethrowFactoryGitThrottleError(error);
    }
  }
  const candidate = branch?.candidate;
  if (candidate && !selection) return {
    projectKey,
    repository: {
      host: HOST,
      owner,
      name: remote.repo,
      repositoryKey: `${HOST}/${owner}/${remote.repo}`.toLowerCase(),
    },
    authority: { source: "local_owner_git", observedAt: candidate.authority.observedAt },
    inventory: "unobserved", pullRequests: [], truncated: false, candidate,
  };

  const key = repositoryKey({ ...remote, provider: "github" });
  const readStatuses = ({ inventory, details }: RepositoryCache) => {
    const numbers = new Set(inventory.rows.slice(0, limit).map(({ pr }) => pr.number));
    for (const { pr } of inventory.extraRows ?? []) numbers.add(pr.number);
    for (const number of details.keys()) numbers.add(number);
    if (selection) numbers.add(selection.number);
    return ports.cachedStatuses([...numbers].map((number) => statusKey(inventory.repository, number)));
  };
  let entry = ports.forgeCache.get(key);
  if (selection && entry && entry.inventory.repository.id !== selection.repositoryId) repositoryError();
  let statuses: Awaited<ReturnType<FactoryEvidencePorts["cachedStatuses"]>> | undefined;
  let detail = selection && entry?.details.get(selection.number);
  let retry: { inventory: Inventory; listed?: InventoryRow; status: CachedStatus; sampledAt: number } | undefined;
  if (selection && detail && entry && !refresh) {
    const { inventory } = entry;
    statuses = await readStatuses(entry);
    const listed = inventoryRows(inventory).find(({ pr }) => pr.number === selection.number);
    const sampledAt = listed ? inventory.sampledAt : detail.sampledAt;
    const status = registryStatus(inventory, listed ?? detail.value?.row, sampledAt, statuses.get(statusKey(inventory.repository, selection.number)));
    if (!matchesRevision(listed, status, detail)
      && (entry.order > detail.order || (status?.fetchedAt ?? 0) > detail.observedAt)) {
      if (status) retry = { inventory, listed, status, sampledAt };
      detail = undefined;
    }
  }
  const pinned = await pinnedNumbers(ports, projectKey, `${owner}/${remote.repo}`);
  const cachedInventory = entry?.inventory;
  const hasMissingPinned = Boolean(
    cachedInventory
    && pinned.some((number) =>
      !cachedInventory.queriedPinned?.has(number)
      && !inventoryRows(cachedInventory).some(({ pr }) => pr.number === number),
    ),
  );
  if (refresh || !entry || entry.invalidated || (selection && !detail) || hasMissingPinned) {
    const fetchPinnedSet = new Set<number>(pinned);
    if (entry?.inventory.queriedPinned) {
      for (const number of entry.inventory.queriedPinned) {
        if (fetchPinnedSet.size >= FACTORY_PINNED_PR_LIMIT) break;
        fetchPinnedSet.add(number);
      }
    }
    const fetchPinned = [...fetchPinnedSet].sort((a, b) => b - a);
    entry = await ports.forgeCache.fetch(key, selection, !!retry, async () => {
      const next = await observeGithub(ports, remote, selection, now, fetchPinned);
      // A cache-miss read for an already known revision can lag behind that
      // observation. Keep the requested subject and cache the unsuccessful read.
      if (retry && next.detail && !matchesRevision(retry.listed, retry.status, next.detail)) {
        return { inventory: retry.inventory, detail: { ...next.detail, sampledAt: retry.sampledAt } };
      }
      return next;
    }, fetchPinned);
    detail = selection && entry.details.get(selection.number);
    statuses = undefined;
  }
  const { inventory } = entry;
  const { repository, rows, observedAt } = inventory;
  if (selection && selection.repositoryId !== repository.id) repositoryError();
  const canonical = statuses ?? await readStatuses(entry);
  const statusFor = (number: number) => {
    const key = statusKey(repository, number);
    const cached = canonical.get(key);
    const live = ports.liveStatus?.(key);
    return live && (!cached || (cached.pr.lifecycleState !== "merged" && live.fetchedAt >= cached.fetchedAt))
      ? live : cached;
  };
  const terminalPullRequestNumbers: number[] = [];
  const mergedPullRequestHeads: Array<{ number: number; headOid: string }> = [];
  const recordTerminal = (number: number, lifecycle: string | undefined, headOid?: string) => {
    if (lifecycle !== "merged" && lifecycle !== "closed") return;
    terminalPullRequestNumbers.push(number);
    if (lifecycle === "merged" && headOid) mergedPullRequestHeads.push({ number, headOid });
  };
  const pageNumbers = new Set(rows.slice(0, limit).map(({ pr }) => pr.number));
  const page = [
    ...rows.slice(0, limit),
    ...(inventory.extraRows ?? []).filter(({ pr }) => !pageNumbers.has(pr.number)),
  ];
  const observePage = () => page.map((row) => {
    const number = row.pr.number;
    const scoped = scopedStatus(inventory, row, statusFor(number));
    const status = currentStatus(scoped, inventory.sampledAt);
    const pr = canonicalizeRow(row, status);
    const effectiveHead = pr.revision?.headOid ?? oid(status?.pr.headSha) ?? row.head;
    const cached = entry.details.get(number);
    if (cached && status && status.fetchedAt > cached.sampledAt) {
      invalidateChecks(cached, oid(status.pr.headSha), pr.activity?.checks);
    }
    recordTerminal(number, pr.lifecycle, status ? oid(status.pr.headSha) : row.head);
    return { pr, effectiveHead, enrichment: status ?? scoped, isNewerThanInventory: Boolean(status) };
  }).filter(({ pr }) => pr.lifecycle === "open");
  let openEntries = observePage();
  const localStates = ports.readLocalPrStates
    ? await ports.readLocalPrStates(
      repository,
      openEntries.map(({ pr, effectiveHead }) => ({
        number: pr.number,
        headOid: effectiveHead,
        ...(pr.revision?.baseOid ? { baseOid: pr.revision.baseOid } : {}),
      })),
      now(),
      { projectKey, path: project.path, waitForReviewCoverage },
    )
    : undefined;
  // Review enrichment can wait on peers and coverage. Reconcile one bounded
  // batch from the owner cache after that wait, without another Forge read.
  const observedHeads = new Map(openEntries.map(({ pr, effectiveHead }) => [pr.number, effectiveHead]));
  if (localStates && ports.liveStatus) {
    terminalPullRequestNumbers.length = 0;
    mergedPullRequestHeads.length = 0;
    openEntries = observePage();
  }
  const allOpenPullRequests = openEntries.map(({ pr, effectiveHead, enrichment, isNewerThanInventory }) => {
    const threadState = observedHeads.get(pr.number) === effectiveHead ? localStates?.get(pr.number) : undefined;
    const { prPatch, localPatch } = cachedEnrichmentForPr(pr, effectiveHead, enrichment, isNewerThanInventory);
    const enrichedPr = prPatch ? { ...pr, ...prPatch } : pr;
    if (!threadState && !localPatch) return enrichedPr;
    const localState: FactoryLocalPullRequestState = threadState
      ? { ...threadState, ...localPatch }
      : {
        threads: [],
        agentRunning: false,
        snoozed: false,
        settled: false,
        ...localPatch,
      };
    return { ...enrichedPr, localState };
  });
  const viewerLogin = inventory.viewerLogin;
  const prImport = normalizeFactoryPrImportPolicy(ports.prImportPolicy?.(projectKey));
  const imported = new Set(ports.importedPullRequestNumbers?.(projectKey, `${repository.owner}/${repository.name}`) ?? []);
  const pullRequests: FactoryProjectPullRequest[] = [];
  const remotePullRequests: FactoryRemotePullRequest[] = [];
  for (const pr of allOpenPullRequests) {
    const category = classifyFactoryPrScope({
      author: pr.activity?.author,
      isBot: pr.activity?.isBot,
      viewerLogin,
      hasLinkedThread: factoryPullRequestHasLinkedThread(pr),
    });
    const decision = factoryPrImportDecision({ category, policy: prImport, explicitlyImported: imported.has(pr.number) });
    if (decision.imported) {
      pullRequests.push(pr);
    } else if (category !== "linked_thread" && remotePullRequests.length < REMOTE_PR_LIST_LIMIT) {
      remotePullRequests.push(remotePullRequest(pr, category));
    }
  }
  const listedNumbers = new Set(page.map(({ pr }) => pr.number));
  for (const [number, cached] of entry.details) {
    const row = cached.value?.row;
    if (listedNumbers.has(number) || !row) continue;
    const status = registryStatus(inventory, row, cached.sampledAt, statusFor(number));
    recordTerminal(number, status?.pr.lifecycleState, oid(status?.pr.headSha));
    if (status && status.fetchedAt > cached.sampledAt) {
      invalidateChecks(cached, oid(status.pr.headSha), canonicalizeRow(row, status).activity?.checks);
    }
  }
  const result: FactoryProjectProjection = {
    projectKey,
    repository,
    authority: { source: "local_owner_github", observedAt },
    ...(viewerLogin ? { viewerLogin } : {}),
    inventory: "observed",
    pullRequests,
    prImport,
    ...(remotePullRequests.length > 0 ? { remotePullRequests } : {}),
    truncated: inventory.truncated || rows.length > limit,
    candidate,
    ...(terminalPullRequestNumbers.length ? { terminalPullRequestNumbers } : {}),
    ...(mergedPullRequestHeads.length ? { mergedPullRequestHeads } : {}),
  };
  if (!selection || !detail) return result;
  const listed = inventoryRows(inventory).find(({ pr }) => pr.number === selection.number);
  const status = scopedStatus(inventory, listed ?? detail.value?.row, statusFor(selection.number));
  const current = currentStatus(status, listed ? inventory.sampledAt : detail.sampledAt);
  if (!matchesRevision(listed, current, detail)) return { ...result, selected: { kind: "revision_changed" } };
  if (!detail.value) return { ...result, selected: { kind: "absent" } };

  const node = detail.value;
  const currentActivity = listed && entry.order > detail.order ? listed.pr.activity : node.row.pr.activity;
  const pullRequest = canonicalizeRow({ ...node.row, pr: { ...node.row.pr, activity: currentActivity } }, current);
  const revision = pullRequest.revision ?? undefined;
  const comparableRollup = !detail.checksInvalidated && status && status.fetchedAt >= detail.sampledAt
    ? node.checks.checkRollup : undefined;
  const cache = revision ? cacheReceipt(status, revision, now(), comparableRollup) : undefined;
  const evidence = deriveFactoryEvidence({
    repositoryId: repository.id, pullRequest, revision, expected: selection.expected,
    ...detailChecks(detail, pullRequest, cache), requiredChecks: selection.requiredChecks ?? [], cache,
    ...(currentActivity?.review === node.row.pr.activity?.review ? node.reviews : noReviews),
    mergeCommitOid: node.mergeCommitOid,
    assessment: selection.assessment,
  });
  const observed = { kind: "observed", evidence, change: node.change, observedAt: detail.observedAt } as const;
  if (!candidate) return { ...result, selected: observed };
  const baseBranch = branch?.baseBranch;
  const anchor = candidate.workItem;
  if (!pullRequest.firstParty || node.headRef !== candidate.branch || !baseBranch || node.baseRef !== baseBranch
    || (anchor.provider === "github" && anchor.kind === "pull_request"
      && (anchor.repositoryId !== repository.id || anchor.number !== pullRequest.number))) {
    return { ...result, candidate: { ...candidate, publication: "mismatch" } };
  }
  const confirmed = revision !== undefined && candidate.headOid === revision.headOid && candidate.baseOid === revision.baseOid;
  return {
    ...result, selected: observed,
    candidate: confirmed ? { ...candidate, stage: "published", publication: "confirmed" }
      : { ...candidate, publication: "revision_changed" },
  };
}

type FactoryRemoteSearchPorts = Pick<
  FactoryEvidencePorts,
  "resolveProject" | "github" | "prImportPolicy" | "importedPullRequestNumbers" | "linkedPullRequestNumbers" | "readLocalPrStates" | "now"
>;

const REMOTE_AUTHOR_FILTERS: readonly FactoryRemotePrAuthorFilter[] = ["mine", "others", "bots", "any"];

function remoteSearchRequest(value: unknown) {
  const input = record(value);
  const projectKey = text(input.projectKey, 4096);
  const repository = text(input.repository, 100);
  const query = input.query === undefined ? "" : typeof input.query === "string" && input.query.length <= 400 ? input.query : undefined;
  const author = input.author === undefined ? "any" : REMOTE_AUTHOR_FILTERS.find((filter) => filter === input.author);
  if (!isFactoryProjectKey(projectKey) || !repository || !/^[a-z0-9_.-]+$/i.test(repository)
    || query === undefined || !author) {
    throw new Error("Search pull requests for a registered GitHub project.");
  }
  return { projectKey, repository, query, author };
}

/**
 * The explicit "find remote PRs" read. It only reads GitHub and local thread
 * and import state; it never persists anything. A number or URL reads that PR
 * directly; anything else runs a GitHub search pinned to
 * `repo:<owner>/<name> is:pr is:open`.
 */
export async function searchFactoryRemotePullRequests(
  value: unknown,
  ports: FactoryRemoteSearchPorts,
): Promise<FactoryRemotePrSearchResult> {
  const { projectKey, repository: name, query: rawQuery, author } = remoteSearchRequest(value);
  let project: Awaited<ReturnType<ProjectResolver>>;
  try {
    project = await ports.resolveProject(projectKey);
  } catch (error) {
    rethrowFactoryGitThrottleError(error);
  }
  const remote = project?.origin;
  if (!project || !remote || remote.host !== HOST || remote.owner.includes("/") || remote.repo.toLowerCase() !== name.toLowerCase()) {
    throw new Error("Search pull requests for a registered GitHub project.");
  }
  const parsed = parseFactoryRemotePrQuery(rawQuery, { owner: remote.owner, name: remote.repo });
  if (parsed.kind === "invalid") throw new Error(parsed.reason);
  const byNumber = parsed.kind === "number";
  const response = record(await ports.github({ ...remote, provider: "github" }, {
    path: "", graphql: true,
    allowMissingSelectedPullRequest: byNumber,
    body: byNumber
      ? {
        query: `query FactoryRemotePr($owner: String!, $name: String!, $number: Int!) {
  viewer { login }
  repository(owner: $owner, name: $name) { id nameWithOwner selected: pullRequest(number: $number) { ${REMOTE_ROW} } }
}`,
        variables: { owner: remote.owner, name: remote.repo, number: parsed.number },
      }
      : {
        query: `query FactoryRemotePrs($owner: String!, $name: String!, $search: String!, $limit: Int!) {
  viewer { login }
  repository(owner: $owner, name: $name) { id nameWithOwner }
  search(query: $search, type: ISSUE, first: $limit) { issueCount nodes { ... on PullRequest { ${REMOTE_ROW} } } }
}`,
        variables: {
          owner: remote.owner,
          name: remote.repo,
          search: factoryRemotePrSearchString({ owner: remote.owner, name: remote.repo }, parsed, author),
          limit: FACTORY_REMOTE_PR_SEARCH_LIMIT,
        },
      },
  }));
  const data = record(response.data);
  const repo = record(data.repository);
  const id = text(repo.id, 256);
  const fullName = text(repo.nameWithOwner, 101 + remote.owner.length);
  const repoName = fullName?.split("/")[1];
  if (!id || !repoName || fullName?.toLowerCase() !== `${remote.owner}/${remote.repo}`.toLowerCase()) repositoryError();
  const repository = {
    host: HOST, id, owner: remote.owner, name: repoName,
    repositoryKey: `${HOST}/${remote.owner}/${repoName}`.toLowerCase(),
  } as const;
  const viewerLogin = text(record(data.viewer).login, 100);
  const policy = normalizeFactoryPrImportPolicy(ports.prImportPolicy?.(projectKey));
  const imported = new Set(ports.importedPullRequestNumbers?.(projectKey, `${remote.owner}/${repoName}`) ?? []);
  const linked = new Set(await ports.linkedPullRequestNumbers?.(repository.repositoryKey) ?? []);
  const search = record(data.search);
  const nodes = byNumber ? (repo.selected ? [repo.selected] : []) : Array.isArray(search.nodes) ? search.nodes : [];
  const parsedOpen: Array<{ node: RecordValue; pr: FactoryProjectPullRequest }> = [];
  let notice: string | undefined;
  for (const raw of nodes.slice(0, FACTORY_REMOTE_PR_SEARCH_LIMIT)) {
    const node = record(raw);
    if (!positiveInt(node.number, 2_147_483_647)) continue;
    const pr = prRow(node, repository);
    if (pr.lifecycle !== "open") {
      notice = `#${pr.number} is ${pr.lifecycle}. Factory imports open pull requests.`;
      continue;
    }
    parsedOpen.push({ node, pr });
  }
  const now = ports.now ?? Date.now;
  const localStates = ports.readLocalPrStates && parsedOpen.length > 0
    ? await ports.readLocalPrStates(
      repository,
      parsedOpen.map(({ pr }) => ({
        number: pr.number,
        ...(pr.revision?.headOid ? { headOid: pr.revision.headOid } : {}),
        ...(pr.revision?.baseOid ? { baseOid: pr.revision.baseOid } : {}),
      })),
      now(),
      { projectKey, path: project.path, waitForReviewCoverage: false },
    )
    : undefined;
  const viewerLower = viewerLogin?.trim().toLowerCase();
  const rows: FactoryRemotePrSearchRow[] = [];
  for (const { node, pr } of parsedOpen) {
    const login = text(record(node.author).login, 100);
    const isBot = isFactoryBotAuthor(login, record(node.author).__typename === "Bot");
    const isViewerAuthor = Boolean(viewerLower && login && login.trim().toLowerCase() === viewerLower);
    const localState = localStates?.get(pr.number);
    const hasLinkedThread = linked.has(pr.number) || factoryPullRequestHasLinkedThread({ localState });
    const category = classifyFactoryPrScope({ author: login, isBot, viewerLogin, hasLinkedThread });
    if (!byNumber) {
      if (author === "bots" && !isBot) continue;
      if (author === "others" && (isBot || isViewerAuthor)) continue;
    }
    const decision = factoryPrImportDecision({ category, policy, explicitlyImported: imported.has(pr.number) });
    const updatedAt = githubTimestamp(node.updatedAt);
    rows.push({
      number: pr.number,
      title: pr.title,
      url: pr.url,
      draft: pr.draft,
      category,
      ...(login ? { author: login } : {}),
      ...(isBot ? { isBot: true } : {}),
      ...(pr.headRefName ? { headRefName: pr.headRefName } : {}),
      ...(pr.createdAt !== undefined ? { createdAt: pr.createdAt } : {}),
      ...(updatedAt !== undefined ? { updatedAt } : {}),
      ...(decision.imported ? { importReason: decision.reason } : {}),
    });
  }
  if (byNumber && nodes.length === 0) notice = `No pull request #${parsed.number} in ${remote.owner}/${repoName}.`;
  const issueCount = count(search.issueCount);
  return {
    projectKey,
    repository: { id, owner: remote.owner, name: repoName, repositoryKey: repository.repositoryKey },
    ...(viewerLogin ? { viewerLogin } : {}),
    pullRequests: rows,
    truncated: !byNumber && issueCount !== undefined && issueCount > nodes.length,
    ...(notice ? { notice } : {}),
  };
}
