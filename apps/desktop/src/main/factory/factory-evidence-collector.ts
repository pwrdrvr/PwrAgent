import path from "node:path";
import { deriveFactoryEvidence } from "@pwragent/owner-core/factory-evidence";
import { buildPullRequestStatusKey, type PrSummary } from "@pwragent/shared/contracts/navigation";
import type { ThreadReview } from "@pwragent/shared/contracts/thread-reviews";
import {
  FACTORY_PROJECT_PAGE_LIMIT,
  type FactoryBranchSelection, type FactoryChangeSummary, type FactoryEvidenceSnapshot, type FactoryProjectProjection,
  type FactoryProjectPullRequest, type FactoryProjectReadRequest, type FactoryPullRequestActivity,
  type FactoryReceiptProjection, type FactoryReceiptStatus,
} from "@pwragent/shared/factory-projection";
import { parseFactoryWorkItem, type FactoryWorkItem } from "@pwragent/shared/factory-work-item";
import { isGitObjectId } from "@pwragent/shared/git-object-id";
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
const REPOSITORY_CACHE_LIMIT = 32;

const ROW = "number title state isDraft headRepository { id } headRefOid baseRefOid baseRef { target { oid } }";
// Read with the list so every row has a lane before it is opened.
const ACTIVITY = `author { login } updatedAt additions deletions changedFiles reviewDecision
        commits(last: 1) { nodes { commit { oid statusCheckRollup { state } } } }`;
const PROJECT_QUERY = `query FactoryProject($owner: String!, $name: String!, $limit: Int!) {
  repository(owner: $owner, name: $name) {
    id nameWithOwner
    pullRequests(first: $limit, states: [OPEN], orderBy: {field: CREATED_AT, direction: DESC}) {
      nodes { ${ROW} ${ACTIVITY} }
      pageInfo { hasNextPage }
    }
  }
}`;

const SELECTION_QUERY = PROJECT_QUERY.replace(
  "$limit: Int!", "$limit: Int!, $number: Int!",
).replace("id nameWithOwner", `id nameWithOwner
    selected: pullRequest(number: $number) {
      ${ROW}
      headRefName baseRefName mergeCommit { oid }
      additions deletions changedFiles body reviewDecision
      files(first: ${FILE_LIMIT}) { pageInfo { hasNextPage } nodes { path additions deletions } }
      commits(last: 1) { nodes { commit {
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
    }`);

type RecordValue = Record<string, unknown>;
type ProjectResolver = (key: string) => Promise<{ path: string; origin?: GitHubRepoRef } | undefined>;
type CachedStatus = { pr: Pick<PrSummary, "headSha" | "baseSha" | "checkState" | "lifecycleState" | "reviewState" | "title" | "checksAllSkipped">; fetchedAt: number };

interface FactoryEvidencePorts {
  resolveProject: ProjectResolver;
  forgeCache: FactoryForgeCache;
  github: ForgeCiClient["requestGithub"];
  cachedStatuses: (keys: readonly string[]) => ReadonlyMap<string, CachedStatus | undefined>
    | Promise<ReadonlyMap<string, CachedStatus | undefined>>;
  readReview: (id: string) => ThreadReview | undefined;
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
  if (!projectKey?.startsWith("directory:") || !repository || !/^[a-z0-9_.-]+$/i.test(repository)
    || !positiveInt(limit, FACTORY_PROJECT_PAGE_LIMIT)
    || (input.refresh !== undefined && typeof input.refresh !== "boolean")) requestError();
  const refresh = input.refresh === true;
  const candidate = readFactoryBranchSelection(input.candidate);
  if (input.selection === undefined) return { projectKey, repository, limit, refresh, candidate };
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
  return { projectKey, repository, limit, refresh, candidate, selection: {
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
  return {
    number, title: typeof node.title === "string" ? node.title.slice(0, 300) : "",
    lifecycle: state === "OPEN" ? "open" : state === "CLOSED" ? "closed" : "merged",
    url: `https://${HOST}/${repository.owner}/${repository.name}/pull/${number}`,
    draft: node.isDraft === true,
    firstParty, revision: firstParty ? revision : undefined,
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
  const commits = record(node.commits).nodes;
  const commit = Array.isArray(commits) && commits.length === 1 ? record(record(commits[0]).commit) : undefined;
  const headOid = oid(node.headRefOid);
  // A rollup reported for another commit says nothing about this head.
  const checks = !commit || !headOid || oid(commit.oid) !== headOid ? undefined
    : commit.statusCheckRollup === null ? "absent" : ROLLUP[String(record(commit.statusCheckRollup).state)];
  const review = REVIEW_DECISION[String(node.reviewDecision)];
  const activity: FactoryPullRequestActivity = {
    ...(author ? { author } : {}),
    ...(Number.isFinite(updatedAt) ? { updatedAt } : {}),
    ...(additions !== undefined && deletions !== undefined && files !== undefined ? { size: { additions, deletions, files } } : {}),
    ...(checks ? { checks } : {}),
    ...(review ? { review } : {}),
  };
  return { ...row, activity };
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
  return {
    files,
    truncated: record(page.pageInfo).hasNextPage !== false || files.length < changedFiles,
    additions: count(node.additions) ?? files.reduce((sum, file) => sum + file.additions, 0),
    deletions: count(node.deletions) ?? files.reduce((sum, file) => sum + file.deletions, 0),
    changedFiles,
    visualProof: hasVisualProof(node.body),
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

function readInventoryRow(node: RecordValue, repository: Repository) {
  return { pr: inventoryRow(node, repository), head: oid(node.headRefOid) };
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

type Detail = { value: ReturnType<typeof readDetail> | null; observedAt: number; listed?: InventoryRow };
type Inventory = { repository: Repository; rows: InventoryRow[]; truncated: boolean; observedAt: number };
type Observation = { inventory: Inventory; detail?: Detail };
type RepositoryCache = { inventory: Inventory; order: number; details: Map<number, Detail & { order: number }> };

function putBounded<K, V>(map: Map<K, V>, key: K, value: V, capacity: number) {
  map.delete(key);
  map.set(key, value);
  if (map.size > capacity) map.delete(map.keys().next().value!);
}

/** Provider observations shared by Factory windows and operator reads for this owner. */
export class FactoryForgeCache {
  private readonly repositories = new Map<string, RepositoryCache>();
  private readonly pending = new Map<string, Promise<RepositoryCache>>();
  private order = 0;

  get(key: string) {
    const entry = this.repositories.get(key);
    if (entry) putBounded(this.repositories, key, entry, REPOSITORY_CACHE_LIMIT);
    return entry;
  }

  fetch(key: string, selection: Selection | undefined, load: () => Promise<Observation>): Promise<RepositoryCache> {
    const requestKey = JSON.stringify([key, selection?.repositoryId, selection?.number]);
    const pending = this.pending.get(requestKey);
    if (pending) return pending;
    const order = ++this.order;
    const request = load().then(({ inventory, detail }) => {
      const current = this.repositories.get(key);
      const sameRepository = current?.inventory.repository.id === inventory.repository.id;
      if (current && !sameRepository && current.order > order) return current;
      const details = current && sameRepository ? current.details : new Map<number, Detail & { order: number }>();
      const entry = current && sameRepository && current.order > order
        ? { ...current, details } : { inventory, order, details };
      if (selection && detail && (entry.details.get(selection.number)?.order ?? 0) <= order) {
        putBounded(entry.details, selection.number, { ...detail, order }, FACTORY_PROJECT_PAGE_LIMIT);
      }
      putBounded(this.repositories, key, entry, REPOSITORY_CACHE_LIMIT);
      return entry;
    }).finally(() => this.pending.delete(requestKey));
    this.pending.set(requestKey, request);
    return request;
  }
}

function repositoryError(): never {
  throw new Error("The selected project repository could not be confirmed by GitHub.");
}

async function observeGithub(
  ports: FactoryEvidencePorts, remote: GitHubRepoRef, selection: Selection | undefined, now: () => number,
): Promise<Observation> {
  const response = record(await ports.github({ ...remote, provider: "github" }, {
    path: "", graphql: true,
    allowMissingSelectedPullRequest: selection !== undefined,
    body: {
      query: selection ? SELECTION_QUERY : PROJECT_QUERY,
      variables: { owner: remote.owner, name: remote.repo, limit: FACTORY_PROJECT_PAGE_LIMIT, ...(selection ? { number: selection.number } : {}) },
    },
  }));
  const data = record(record(response.data).repository);
  const id = text(data.id, 256);
  const fullName = text(data.nameWithOwner, 101 + remote.owner.length);
  const name = fullName?.split("/")[1];
  if ((Array.isArray(response.errors) && response.errors.length > 0)
    || !id || !name || fullName?.toLowerCase() !== `${remote.owner}/${remote.repo}`.toLowerCase()
    || (selection && id !== selection.repositoryId)) repositoryError();

  const repository = { host: HOST, id, owner: remote.owner, name } as const;
  const observedAt = now();
  const page = record(data.pullRequests);
  const morePullRequests = record(page.pageInfo).hasNextPage;
  if (!Array.isArray(page.nodes) || (selection && data.selected === null && typeof morePullRequests !== "boolean")) {
    throw new Error("GitHub returned an invalid project PR list.");
  }
  const rows = page.nodes.slice(0, FACTORY_PROJECT_PAGE_LIMIT).map((node) => readInventoryRow(record(node), repository));
  return {
    inventory: {
      repository, observedAt,
      rows,
      truncated: morePullRequests !== false || page.nodes.length > FACTORY_PROJECT_PAGE_LIMIT,
    },
    detail: selection ? {
      observedAt,
      value: data.selected === null ? null : readDetail(record(data.selected), repository, selection),
      listed: rows.find(({ pr }) => pr.number === selection.number),
    } : undefined,
  };
}

function statusKey(repository: Repository, number: number) {
  return buildPullRequestStatusKey({ provider: HOST, org: repository.owner, repo: repository.name, number });
}

function matchesRevision(expected: InventoryRow | undefined, known: CachedStatus | undefined, detail: Detail) {
  const status = known?.pr.lifecycleState ? known.pr : undefined;
  const head = oid(status?.headSha);
  const base = oid(status?.baseSha);
  const listedBase = expected?.pr.revision?.baseOid;
  if (!detail.value) return expected?.head === detail.listed?.head && listedBase === detail.listed?.pr.revision?.baseOid;
  const { row } = detail.value;
  return (!head || head === row.head)
    && (!expected?.head || (expected.head === row.head && expected.pr.firstParty === row.pr.firstParty))
    && (!base || !row.pr.firstParty || base === row.pr.revision?.baseOid)
    && (!listedBase || !row.pr.firstParty || listedBase === row.pr.revision?.baseOid)
    && (!status?.lifecycleState || status.lifecycleState === row.pr.lifecycle);
}

const OWNER_CHECKS = {
  passing: "passed", failing: "failed", pending: "pending", unknown: undefined,
} as const;

function canonicalizeRow({ pr, head }: InventoryRow, status: CachedStatus | undefined, observedAt: number): FactoryProjectPullRequest {
  if (!status?.pr.lifecycleState) return pr;
  const observed = status.pr;
  const liveHead = oid(observed.headSha);
  const liveBase = oid(observed.baseSha);
  const headMoved = !!liveHead && liveHead !== head;
  const baseMoved = !!liveBase && !!pr.revision && liveBase !== pr.revision.baseOid;
  const activity = pr.activity;
  const superseded = (headMoved || baseMoved) && status.fetchedAt < observedAt;
  const checks = superseded ? undefined : observed.checkState && liveHead
    ? observed.checksAllSkipped ? undefined : OWNER_CHECKS[observed.checkState]
    : headMoved ? undefined : activity?.checks;
  const revision = !pr.firstParty ? undefined
    : liveHead && liveBase && liveHead.length === liveBase.length ? { headOid: liveHead, baseOid: liveBase }
      : headMoved ? null : pr.revision;
  return {
    ...pr, revision, title: observed.title ?? pr.title,
    lifecycle: observed.lifecycleState ?? pr.lifecycle,
    draft: observed.reviewState ? observed.reviewState === "draft" : pr.draft,
    activity: { ...activity, checks, ...(headMoved || baseMoved ? { size: undefined, review: undefined } : {}) },
  };
}

function detailChecks(value: NonNullable<Detail["value"]>, pr: FactoryProjectPullRequest, cache: FactoryReceiptProjection | undefined) {
  if (cache?.status === "conflict" || pr.activity?.checks === value.row.pr.activity?.checks) return value.checks;
  // Keep the newer aggregate, but withdraw context receipts from the superseded rollup.
  const rollup = pr.activity?.checks === "failed" ? "FAILURE" : pr.activity?.checks === "pending" ? "PENDING" : undefined;
  return { ...noChecks, checkRollup: rollup };
}

export async function collectFactoryProject(value: unknown, ports: FactoryEvidencePorts): Promise<FactoryProjectProjection> {
  const { projectKey, repository: name, limit = FACTORY_PROJECT_PAGE_LIMIT, refresh, selection, candidate: requestedBranch } = readRequest(value);
  const project = await ports.resolveProject(projectKey);
  const remote = project?.origin;
  if (!project || !remote || remote.host !== HOST || remote.owner.includes("/") || remote.repo.toLowerCase() !== name.toLowerCase()) requestError();
  const owner = remote.owner;
  const now = ports.now ?? Date.now;
  const branch = requestedBranch ? await readFactoryBranch(project.path, `${HOST}/${owner}/${remote.repo}`, requestedBranch, ports.readReview, now) : undefined;
  const candidate = branch?.candidate;
  if (candidate && !selection) return {
    projectKey, repository: { host: HOST, owner, name: remote.repo },
    authority: { source: "local_owner_git", observedAt: candidate.authority.observedAt },
    inventory: "unobserved", pullRequests: [], truncated: false, candidate,
  };

  const key = repositoryKey({ ...remote, provider: "github" });
  const readStatuses = ({ repository, rows }: Inventory) => {
    const numbers = new Set(rows.slice(0, limit).map(({ pr }) => pr.number));
    if (selection) numbers.add(selection.number);
    return ports.cachedStatuses([...numbers].map((number) => statusKey(repository, number)));
  };
  let entry = ports.forgeCache.get(key);
  if (selection && entry && entry.inventory.repository.id !== selection.repositoryId) repositoryError();
  let statuses: Awaited<ReturnType<FactoryEvidencePorts["cachedStatuses"]>> | undefined;
  let detail = selection && entry?.details.get(selection.number);
  if (selection && detail && entry && !refresh) {
    const { inventory } = entry;
    statuses = await readStatuses(inventory);
    const listed = inventory.rows.find(({ pr }) => pr.number === selection.number);
    const status = statuses.get(statusKey(inventory.repository, selection.number));
    // Retry a mismatched detail only after a newer observation identifies a
    // different revision. A lagging provider response can also be cached.
    if (!matchesRevision(listed, status, detail)
      && (entry.order > detail.order || (status?.fetchedAt ?? 0) > detail.observedAt)) detail = undefined;
  }
  if (refresh || !entry || (selection && !detail)) {
    entry = await ports.forgeCache.fetch(key, selection, () => observeGithub(ports, remote, selection, now));
    detail = selection && entry.details.get(selection.number);
    statuses = undefined;
  }
  const { inventory } = entry;
  const { repository, rows, observedAt } = inventory;
  if (selection && selection.repositoryId !== repository.id) repositoryError();
  const page = rows.slice(0, limit);
  const canonical = statuses ?? await readStatuses(inventory);
  const result: FactoryProjectProjection = {
    projectKey, repository, authority: { source: "local_owner_github", observedAt },
    inventory: "observed",
    pullRequests: page.map((row) => canonicalizeRow(row, canonical.get(statusKey(repository, row.pr.number)), observedAt))
      .filter((pr) => pr.lifecycle === "open"),
    truncated: inventory.truncated || rows.length > limit, candidate,
  };
  if (!selection || !detail) return result;
  const listed = rows.find(({ pr }) => pr.number === selection.number);
  const status = canonical.get(statusKey(repository, selection.number));
  if (!matchesRevision(listed, status, detail)) return { ...result, selected: { kind: "revision_changed" } };
  if (!detail.value) return { ...result, selected: { kind: "absent" } };

  const node = detail.value;
  const currentActivity = listed && entry.order > detail.order ? listed.pr.activity : node.row.pr.activity;
  const pullRequest = canonicalizeRow({ ...node.row, pr: { ...node.row.pr, activity: currentActivity } }, status, detail.observedAt);
  const revision = pullRequest.revision ?? undefined;
  const cache = revision ? cacheReceipt(status, revision, now(), node.checks.checkRollup) : undefined;
  const evidence = deriveFactoryEvidence({
    repositoryId: repository.id, pullRequest, revision, expected: selection.expected,
    ...detailChecks(node, pullRequest, cache), requiredChecks: selection.requiredChecks ?? [], cache,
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
