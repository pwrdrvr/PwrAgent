import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { graphql } from "@octokit/graphql";
import {
  canonicalForgeHost,
  githubGraphqlBaseUrl,
  isGithubCloudTenancyHost,
} from "@pwragent/shared/forge-hosts";
import { isGithubEnterpriseLogin } from "@pwragent/shared/github-enterprise-hosts";
import {
  recorder as appObservabilityRecorder,
  type GithubHostKind,
  type GithubPollingOperation,
  type GithubPollingTelemetryEvent,
  type GithubSlowModeFailureKind,
} from "@pwragent/shared/app-observability";
import {
  resolvePullRequestIdentity,
  type PrLifecycleState,
  type PrGithubStack,
  type PrMergeMethod,
  type PrMergeQueueStatus,
  type PrSummary,
  type PullRequestHostOutage,
} from "@pwragent/shared/contracts/navigation";
import { buildPwrAgentChildProcessEnv } from "../child-process-env";
import { getMainLogger } from "../log";
import { discoverGhCommands } from "../settings/gh-discovery";
import { getDesktopSettingsService } from "../settings/desktop-settings-singleton";
import { cleanGhAuthEnv, getForgeHostRegistry } from "./forge-host-registry";
import {
  deriveChipStateFromRollup,
  deriveLifecycleState,
  deriveMergeState,
  deriveReviewState,
  findFailedCheckUrl,
  hasChecksStillRunning,
  hasWorkflowRunsStillRunning,
  isSkippedOnlyCheckSetSettling,
  normalizeCommitShas,
  parsePullRequestProvider,
  readSkippedOnlyChecks,
  type GhCheckRunPayload,
  type GhCheckSuitePayload,
} from "./pr-derivations";
import type { GithubTerminalNode } from "./pr-terminal-details";
import { githubMergeQueueStatus } from "./pr-merge-queue";
import { isMergeQueueRepository, noteMergeQueueRepository } from "./merge-queue-repositories";
import { getForgeNumberKinds } from "./forge-number-kinds";
import { readsHandsOffLabels } from "./hands-off-label-repositories";
import {
  hasForgeRepositoryName,
  recordForgeRepositoryName,
} from "./forge-repository-names";

const execFileAsync = promisify(execFile);
const graphqlLog = getMainLogger("pwragent:pr-graphql");

/**
 * In-process batched GitHub client for PR discovery and status refresh.
 *
 * Aliased top-level `repository(...)` selections put N PRs from
 * arbitrary repos into ONE request. GitHub bills GraphQL on a node/point model
 * against 5,000 points/hr. The query keeps its connections bounded to one head
 * commit and pages status contexts in batches of 100, stopping as soon as it
 * finds a running check. That lets it preserve failure-while-running state
 * without returning check output. All PR data requests use this client; the
 * `gh` subprocess is limited to exporting its auth token and reporting
 * installation/login status in Settings.
 *
 * An exhausted retry cycle puts every operation on this shared client into a
 * bounded slow mode. That prevents status polling and branch discovery from
 * independently retrying through the same outage. Any GitHub response resets
 * the failure count so normal polling resumes as soon as connectivity returns.
 *
 * Auth is still `gh`'s: we read the token from `gh` rather than asking the
 * operator for a PAT, so there is no new credential to store. Newer CLIs have
 * `gh auth token`; older CLIs only have `gh auth status --show-token`.
 */

/** How many aliased PR lookups go into one GraphQL request. */
export const GITHUB_PR_BATCH_SIZE = 40;
/**
 * Check suites read per head commit. A commit carries one suite per workflow
 * run plus one per installed checks app; PwrAgent's own heads carry at most 9.
 */
const CHECK_SUITE_PAGE_SIZE = 50;

/** GitHub's maximum page size for status check contexts. */
const STATUS_CONTEXT_PAGE_SIZE = 100;
/** Retries per request before giving up on a batch. */
const MAX_RETRIES = 4;
/** Upper bound on any single backoff wait. */
const MAX_BACKOFF_MS = 60_000;
/** Cooldown after GitHub itself answers one complete retry cycle with errors. */
const FAILURE_BACKOFF_BASE_MS = 60_000;
/** Upper bound while GitHub keeps answering with rate limits or server errors. */
const MAX_FAILURE_BACKOFF_MS = 15 * 60_000;
/**
 * Cooldown when no answer arrived at all. That is nearly always this machine's
 * network, which usually returns within seconds and often without a Chromium
 * `online` event, so these waits must stay short enough to notice.
 */
const TRANSPORT_BACKOFF_BASE_MS = 15_000;
const MAX_TRANSPORT_BACKOFF_MS = 60_000;
/** Collapse duplicate Chromium online events from multiple renderer windows. */
export const GITHUB_RECONNECT_DEDUP_MS = 30_000;
/** How long a minted `gh auth token` stays fresh in memory. */
const TOKEN_TTL_MS = 5 * 60_000;

type GhAuthTokenRunner = (
  command: string,
  args: string[],
) => Promise<{ stdout: string; stderr?: string }>;

const GITHUB_TOKEN_PATTERN = /(?:gh[oprsu]_\w+|github_pat_\w+)/;

function findGithubToken(output: { stdout: string; stderr?: string }): string | null {
  return `${output.stdout}\n${output.stderr ?? ""}`.match(GITHUB_TOKEN_PATTERN)?.[0] ?? null;
}

/** Export the credential for the same host this client queries. */
export async function readGithubAuthToken(
  command: string,
  host: string,
  run: GhAuthTokenRunner = async (executable, args) =>
    await execFileAsync(executable, args, {
      env: cleanGhAuthEnv(process.env),
      timeout: 10_000,
      encoding: "utf8",
    }),
): Promise<string | null> {
  try {
    const output = await run(command, [
      "auth",
      "token",
      "--hostname",
      host,
    ]);
    const token = output.stdout.trim();
    if (token) {
      return token;
    }
  } catch {
    // Older gh versions do not have `auth token`; try their status output.
  }

  try {
    const output = await run(command, [
      "auth",
      "status",
      "--hostname",
      host,
      "--show-token",
    ]);
    return findGithubToken(output);
  } catch {
    // This command can print a plaintext token before exiting unsuccessfully.
    // Never propagate its stdout, stderr, or exec error message.
    throw new Error("GitHub CLI authentication status check failed");
  }
}

export async function readGithubDotComAuthToken(command: string, run?: GhAuthTokenRunner): Promise<string | null> {
  return readGithubAuthToken(command, "github.com", run);
}

/**
 * The repo + number that identify a PR *for querying*. This is the PR's BASE
 * repo — a PR number belongs to the repo it was opened against, which for a
 * fork-originated PR is NOT the same as `PrSummary.org`/`repo` (those track the
 * HEAD repo, matching what `gh` reports). Derive this from the PR's URL.
 */
/**
 * Merge details for one PR that has merged or closed. Read once when a merge
 * or close watch fires, never on the poll path. `parents` and `commits(last: 1)`
 * are what `classifyGithubMergeMethod` compares; the last CLOSED_EVENT names
 * who closed an unmerged PR.
 */
const PR_TERMINAL_DETAILS_QUERY = `query PullRequestTerminalDetails($owner: String!, $name: String!, $number: Int!) {
  repository(owner: $owner, name: $name) {
    pullRequest(number: $number) {
      number
      url
      title
      state
      merged
      mergedAt
      closedAt
      baseRefName
      headRefOid
      mergedBy { login }
      mergeCommit {
        oid
        message
        authoredDate
        parents(first: 2) { totalCount }
      }
      commits(last: 1) {
        totalCount
        nodes { commit { oid message authoredDate } }
      }
      timelineItems(last: 1, itemTypes: [CLOSED_EVENT]) {
        nodes { ... on ClosedEvent { actor { login } createdAt } }
      }
    }
  }
}`;

export type PrRef = {
  host?: string;
  owner: string;
  repo: string;
  number: number;
};

function normalizeGithubHost(host?: string): string {
  return canonicalForgeHost(host) ?? "github.com";
}

/**
 * Parse the base-repo ref out of a GitHub or GitHub Enterprise PR URL
 * (`https://<host>/<owner>/<repo>/pull/<number>`).
 */
export function parsePrRefFromUrl(url: string): PrRef | undefined {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return undefined;
  }
  if (parsed.protocol !== "https:" || parsed.username || parsed.password) {
    return undefined;
  }
  const host = canonicalForgeHost(parsed.host);
  if (!host) {
    return undefined;
  }
  const isGithubHost = host === "github.com"
    || isGithubCloudTenancyHost(host)
    || getForgeHostRegistry().resolveHostKind(host) === "github";
  if (!isGithubHost) {
    return undefined;
  }
  const match = parsed.pathname.match(/^\/([^/]+)\/([^/]+)\/pull\/(\d+)\/?$/);
  if (!match) {
    return undefined;
  }
  const number = Number.parseInt(match[3]!, 10);
  if (!Number.isSafeInteger(number) || number <= 0) {
    return undefined;
  }
  return host === "github.com"
    ? { owner: match[1]!, repo: match[2]!, number }
    : { host, owner: match[1]!, repo: match[2]!, number };
}

/**
 * The PullRequest fields the poller reads. `contexts` carries only enough
 * state to distinguish a completed failure from a failure while sibling
 * checks still run. Failed destinations are retained for the auto-fix card;
 * names and output remain deliberately excluded.
 * Later pages are fetched only when this page cannot already prove a check is
 * running. `checkSuites` shows a workflow run that has no check runs yet, and
 * `completedAt` dates a head whose every check was skipped; see
 * `mapGraphqlPrNode`.
 *
 * The diff/commit/timestamp block feeding the chip hover card is free: GitHub
 * prices GraphQL by connection, so plain scalars add no rate-limit points, and
 * `totalCount` rides the `commits` connection this fragment already selects.
 * `updatedAt` is deliberately absent — it moves on every comment and label,
 * which would churn snapshot equality for something no surface displays.
 *
 * `isMergeQueueEnabled` and `mergeQueueEntry` are a scalar and an object, and
 * cost no rate-limit points. So do the three `baseRepository` merge settings,
 * which tell the PR card which merge methods to offer. `stack` and
 * `stackEntry` are objects, also free: 100 PRs cost 1 point with them and
 * without (`rateLimit(dryRun: true)`, 2026-11-25), where a stack's `entries`
 * connection would cost a second. The queue's last event is a connection
 * (`PR_QUEUE_EVENTS_FRAGMENT`), so only the poll of a repository known to use
 * a queue asks for it.
 */
const PR_STATUS_FRAGMENT = `
fragment PrStatus on PullRequest {
  number
  title
  url
  state
  isDraft
  mergeable
  mergeStateStatus
  viewerCanMergeAsAdmin
  baseRefName
  baseRefOid
  headRefOid
  headRefName
  additions
  deletions
  changedFiles
  createdAt
  mergedAt
  closedAt
  headRepository { name }
  headRepositoryOwner { login }
  isMergeQueueEnabled
  mergeQueueEntry { state position enqueuedAt }
  baseRepository { squashMergeAllowed rebaseMergeAllowed mergeCommitAllowed viewerPermission }
  stack { number size }
  stackEntry { position }
  commits(last: 1) {
    totalCount
    nodes {
      commit {
        id
        oid
        statusCheckRollup {
          state
          contexts(first: ${STATUS_CONTEXT_PAGE_SIZE}) {
            pageInfo { hasNextPage endCursor }
            nodes {
              __typename
              ... on CheckRun { conclusion detailsUrl status completedAt }
              ... on StatusContext { state targetUrl }
            }
          }
        }
        checkSuites(first: ${CHECK_SUITE_PAGE_SIZE}) {
          nodes { status workflowRun { id } }
        }
      }
    }
  }
}`;

/**
 * Whether the queue removed the PR, and why, or landed it. A connection, so
 * it costs rate-limit points: with it, a poll of 40 PRs cost 2 points instead
 * of 1 (`rateLimit(dryRun: true)`, 2026-11-17). Only a PR in a repository
 * known to use a merge queue asks for it (`isMergeQueueRepository`). A
 * repository joins that list from `isMergeQueueEnabled` on its first poll, so
 * its removal reasons follow from the next round.
 */
const PR_QUEUE_EVENTS_FRAGMENT = `
fragment PrQueueEvents on PullRequest {
  queueEvents: timelineItems(last: 1, itemTypes: [ADDED_TO_MERGE_QUEUE_EVENT, REMOVED_FROM_MERGE_QUEUE_EVENT]) {
    nodes {
      __typename
      ... on AddedToMergeQueueEvent { createdAt }
      ... on RemovedFromMergeQueueEvent { createdAt reason }
    }
  }
}`;

/**
 * The PR's label names, for a Forge Automation hands-off rule. A connection,
 * so only a PR in a repository such a rule names asks for it
 * (`readsHandsOffLabels`). GitHub caps a PR at 100 labels.
 */
const PR_LABELS_FRAGMENT = `
fragment PrLabels on PullRequest {
  labels(first: 100) { nodes { name } }
}`;

type GraphqlCheckContext = GhCheckRunPayload;

type PrCheckResolution = {
  checksStillRunning: boolean;
  failedCheckUrl?: string;
};

type GraphqlStatusContextPage = {
  nodes?: (GraphqlCheckContext | null)[] | null;
  pageInfo?: {
    hasNextPage?: boolean | null;
    endCursor?: string | null;
  } | null;
};

type GraphqlCommit = {
  id?: string | null;
  oid?: string | null;
  statusCheckRollup?: {
    state?: string | null;
    contexts?: GraphqlStatusContextPage | null;
  } | null;
  checkSuites?: {
    nodes?: (GhCheckSuitePayload | null)[] | null;
  } | null;
};

export type GraphqlPrNode = {
  number: number;
  title?: string | null;
  url: string;
  state: string;
  isDraft: boolean;
  mergeable?: string | null;
  mergeStateStatus?: string | null;
  viewerCanMergeAsAdmin?: boolean | null;
  baseRefName?: string | null;
  baseRefOid?: string | null;
  headRefOid?: string | null;
  headRefName?: string | null;
  additions?: number | null;
  deletions?: number | null;
  changedFiles?: number | null;
  /** ISO-8601 timestamps; converted to epoch ms at this boundary. */
  createdAt?: string | null;
  mergedAt?: string | null;
  closedAt?: string | null;
  headRepository?: { name?: string | null } | null;
  headRepositoryOwner?: { login?: string | null } | null;
  isMergeQueueEnabled?: boolean | null;
  mergeQueueEntry?: {
    state?: string | null;
    position?: number | null;
    enqueuedAt?: string | null;
  } | null;
  baseRepository?: {
    squashMergeAllowed?: boolean | null;
    rebaseMergeAllowed?: boolean | null;
    mergeCommitAllowed?: boolean | null;
    viewerPermission?: string | null;
  } | null;
  stack?: { number?: number | null; size?: number | null } | null;
  stackEntry?: { position?: number | null } | null;
  labels?: {
    nodes?: ({ name?: string | null } | null)[] | null;
  } | null;
  queueEvents?: {
    nodes?: ({
      __typename?: string | null;
      createdAt?: string | null;
      reason?: string | null;
    } | null)[] | null;
  } | null;
  commits?: {
    totalCount?: number | null;
    nodes?: (
      | {
        commit?: GraphqlCommit | null;
      }
      | null
    )[] | null;
  } | null;
};

/** A single aliased `repository { pullRequest }` selection in the response. */
export type BatchedPrResponse = Record<
  string,
  { pullRequest?: GraphqlPrNode | null } | null
>;

type StatusContextPageRef = {
  commitId: string;
  cursor: string;
};

/**
 * Build one GraphQL document that looks up every ref by number, each under its
 * own alias.
 *
 * Owner/name/number are passed as GraphQL VARIABLES, never interpolated into
 * the query string — a repo named `") { … }` must not be able to rewrite the
 * document. Only the alias names (`r0`, `r1`, …) and variable names are
 * generated, and those are derived from the index, not from input.
 */
export function buildBatchedPrQuery(refs: PrRef[]): {
  query: string;
  variables: Record<string, string | number>;
} {
  const variableDecls: string[] = [];
  const selections: string[] = [];
  const variables: Record<string, string | number> = {};
  let queueEvents = false;
  let labels = false;

  refs.forEach((ref, index) => {
    const owner = `o${index}`;
    const name = `n${index}`;
    const number = `p${index}`;
    const queued = isMergeQueueRepository(normalizeGithubHost(ref.host), ref.owner, ref.repo);
    queueEvents ||= queued;
    const labeled = readsHandsOffLabels(ref.owner, ref.repo);
    labels ||= labeled;
    variableDecls.push(`$${owner}: String!`, `$${name}: String!`, `$${number}: Int!`);
    selections.push(
      `  r${index}: repository(owner: $${owner}, name: $${name}) {`
      + ` pullRequest(number: $${number}) { ...PrStatus${queued ? " ...PrQueueEvents" : ""}${labeled ? " ...PrLabels" : ""} } }`,
    );
    variables[owner] = ref.owner;
    variables[name] = ref.repo;
    variables[number] = ref.number;
  });

  // GraphQL refuses a document that defines a fragment it does not use.
  const query = `query PollPullRequests(${variableDecls.join(", ")}) {
${selections.join("\n")}
}
${PR_STATUS_FRAGMENT}${queueEvents ? PR_QUEUE_EVENTS_FRAGMENT : ""}${labels ? PR_LABELS_FRAGMENT : ""}`;

  return { query, variables };
}

/**
 * Fetch one later page of status contexts for every supplied head commit.
 *
 * The initial PR query has already established these are `Commit` nodes, so
 * this can use the global node ID instead of repeating repository/PR lookups.
 * As with the primary batch, only generated aliases and variable names enter
 * the document text; commit IDs and cursors remain variables.
 */
export function buildBatchedStatusContextQuery(refs: StatusContextPageRef[]): {
  query: string;
  variables: Record<string, string | number>;
} {
  const variableDecls: string[] = [];
  const selections: string[] = [];
  const variables: Record<string, string | number> = {};

  refs.forEach((ref, index) => {
    const id = `id${index}`;
    const cursor = `c${index}`;
    variableDecls.push(`$${id}: ID!`, `$${cursor}: String!`);
    selections.push(`
  r${index}: node(id: $${id}) {
    ... on Commit {
      statusCheckRollup {
        contexts(first: ${STATUS_CONTEXT_PAGE_SIZE}, after: $${cursor}) {
          pageInfo { hasNextPage endCursor }
          nodes {
            __typename
            ... on CheckRun { conclusion detailsUrl status }
            ... on StatusContext { state targetUrl }
          }
        }
      }
    }
  }`);
    variables[id] = ref.commitId;
    variables[cursor] = ref.cursor;
  });

  return {
    query: `query PollStatusContextPages(${variableDecls.join(", ")}) {${selections.join("\n")}
}`,
    variables,
  };
}

/**
 * A branch to look up PRs for: "does this branch have a PR?"
 */
export type BranchRef = {
  host?: string;
  owner: string;
  repo: string;
  branch: string;
};

/** Stable key for correlating a branch lookup back to its result. */
export function branchRefKey(ref: BranchRef): string {
  const host = normalizeGithubHost(ref.host);
  const slug = `${ref.owner.toLowerCase()}/${ref.repo.toLowerCase()}#${ref.branch}`;
  return host === "github.com" ? slug : `${host}/${slug}`;
}

/**
 * How many PRs to return per branch. Five preserves the established behavior:
 * a branch that has both a merged PR and a newer open one still surfaces both.
 */
const PRS_PER_BRANCH = 5;

/**
 * Build one aliased document that looks up PRs by head branch across
 * arbitrary repos.
 *
 * PwrGit batches ~50 branches inside a single `repository(...)`; aliasing the
 * repository level too (as the by-number query does) lets branches from
 * different repos share one request as well. Same injection-safe variable
 * discipline: nothing is interpolated.
 */
export function buildBranchPrQuery(refs: BranchRef[]): {
  query: string;
  variables: Record<string, string | number>;
} {
  const variableDecls: string[] = [];
  const selections: string[] = [];
  const variables: Record<string, string | number> = {};
  let labels = false;

  refs.forEach((ref, index) => {
    const owner = `o${index}`;
    const name = `n${index}`;
    const branch = `b${index}`;
    const labeled = readsHandsOffLabels(ref.owner, ref.repo);
    labels ||= labeled;
    variableDecls.push(
      `$${owner}: String!`,
      `$${name}: String!`,
      `$${branch}: String!`,
    );
    selections.push(
      `  r${index}: repository(owner: $${owner}, name: $${name}) {`
      + ` nameWithOwner pullRequests(headRefName: $${branch}, first: ${PRS_PER_BRANCH},`
      + ` orderBy: { field: CREATED_AT, direction: DESC },`
      + ` states: [OPEN, MERGED, CLOSED]) { nodes { ...PrStatus${labeled ? " ...PrLabels" : ""} } } }`,
    );
    variables[owner] = ref.owner;
    variables[name] = ref.repo;
    variables[branch] = ref.branch;
  });

  const query = `query DiscoverPullRequestsByBranch(${variableDecls.join(", ")}) {
${selections.join("\n")}
}
${PR_STATUS_FRAGMENT}${labels ? PR_LABELS_FRAGMENT : ""}`;

  return { query, variables };
}

/** A commit to look up PRs for: "which PR has this commit?" */
export type CommitRef = {
  host?: string;
  owner: string;
  repo: string;
  sha: string;
};

/** Stable key for correlating a commit lookup back to its result. */
export function commitRefKey(ref: CommitRef): string {
  const host = normalizeGithubHost(ref.host);
  const slug = `${ref.owner.toLowerCase()}/${ref.repo.toLowerCase()}@${ref.sha.toLowerCase()}`;
  return host === "github.com" ? slug : `${host}/${slug}`;
}

/**
 * Build one aliased document that looks up the PRs associated with a commit.
 * A commit GitHub has never seen answers `object: null`, which is an
 * authoritative "no PRs", not a failure.
 */
export function buildCommitPrQuery(refs: CommitRef[]): {
  query: string;
  variables: Record<string, string | number>;
} {
  const variableDecls: string[] = [];
  const selections: string[] = [];
  const variables: Record<string, string | number> = {};
  let labels = false;

  refs.forEach((ref, index) => {
    const owner = `o${index}`;
    const name = `n${index}`;
    const sha = `s${index}`;
    const labeled = readsHandsOffLabels(ref.owner, ref.repo);
    labels ||= labeled;
    variableDecls.push(
      `$${owner}: String!`,
      `$${name}: String!`,
      `$${sha}: GitObjectID!`,
    );
    selections.push(
      `  r${index}: repository(owner: $${owner}, name: $${name}) {`
      + ` nameWithOwner object(oid: $${sha}) { ... on Commit {`
      + ` associatedPullRequests(first: ${PRS_PER_BRANCH},`
      + ` orderBy: { field: CREATED_AT, direction: DESC }) { nodes { ...PrStatus${labeled ? " ...PrLabels" : ""} } } } } }`,
    );
    variables[owner] = ref.owner;
    variables[name] = ref.repo;
    variables[sha] = ref.sha;
  });

  const query = `query DiscoverPullRequestsByCommit(${variableDecls.join(", ")}) {
${selections.join("\n")}
}
${PR_STATUS_FRAGMENT}${labels ? PR_LABELS_FRAGMENT : ""}`;

  return { query, variables };
}

/**
 * Build one aliased document that asks what each repository is called now.
 * GitHub resolves a renamed repository's old owner/name to the repository and
 * answers with its new `nameWithOwner`.
 */
export function buildRepositoryNameQuery(refs: Array<Pick<BranchRef, "owner" | "repo">>): {
  query: string;
  variables: Record<string, string | number>;
} {
  const variableDecls: string[] = [];
  const selections: string[] = [];
  const variables: Record<string, string | number> = {};

  refs.forEach((ref, index) => {
    const owner = `o${index}`;
    const name = `n${index}`;
    variableDecls.push(`$${owner}: String!`, `$${name}: String!`);
    selections.push(
      `  r${index}: repository(owner: $${owner}, name: $${name}) { nameWithOwner }`,
    );
    variables[owner] = ref.owner;
    variables[name] = ref.repo;
  });

  const query = `query ResolveRepositoryNames(${variableDecls.join(", ")}) {
${selections.join("\n")}
}`;

  return { query, variables };
}

/** Remember the name GitHub answered for a repository it was asked about. */
function recordAnsweredRepositoryName(
  ref: Pick<BranchRef, "host" | "owner" | "repo">,
  repository: object,
): void {
  const { nameWithOwner } = repository as { nameWithOwner?: unknown };
  if (typeof nameWithOwner === "string") {
    recordForgeRepositoryName(
      { host: normalizeGithubHost(ref.host), owner: ref.owner, repo: ref.repo },
      nameWithOwner,
    );
  }
}

/** How long a repository name lookup waits after finding no GitHub token. */
const REPOSITORY_NAME_TOKEN_RETRY_MS = 60_000;

/** Map one GraphQL PullRequest node onto our shared PrSummary. */
export function mapGraphqlPrNode(
  node: GraphqlPrNode,
  checkResolution?: PrCheckResolution,
  now = Date.now(),
): PrSummary {
  const headCommit = getHeadCommit(node);
  const contextPage = headCommit?.statusCheckRollup?.contexts;
  const contexts = readCheckContexts(contextPage) ?? [];
  // GitHub's rollup only sees check runs that exist. It reports SUCCESS for a
  // head whose every job was skipped, and for one whose real workflow is still
  // queued with no jobs yet. Neither has tested anything.
  const workflowsPending = hasWorkflowRunsStillRunning(
    (headCommit?.checkSuites?.nodes ?? []).filter((suite) => suite !== null),
  );
  // A later page may hold real results, so only a complete page can be
  // skipped-only.
  const skippedOnly = contextPage?.pageInfo?.hasNextPage === true
    ? undefined
    : readSkippedOnlyChecks(contexts);
  const skippedOnlySettling = isSkippedOnlyCheckSetSettling(skippedOnly, now);
  const rollupCheckState = deriveChipStateFromRollup(
    headCommit?.statusCheckRollup?.state,
  );
  const checkState =
    (workflowsPending && (rollupCheckState === "passing" || rollupCheckState === "unknown"))
    || (skippedOnlySettling && rollupCheckState === "passing")
      ? "pending"
      : rollupCheckState;
  const checksStillRunning =
    (checkResolution?.checksStillRunning ?? hasChecksStillRunning(contexts))
    || workflowsPending
    || skippedOnlySettling;
  const failedCheckUrl =
    checkResolution?.failedCheckUrl
    ?? findFailedCheckUrl(contexts);
  const shaped = {
    state: node.state,
    isDraft: node.isDraft,
    mergeable: node.mergeable ?? null,
    mergeStateStatus: node.mergeStateStatus ?? null,
  };
  const commitShas = normalizeCommitShas([headCommit?.oid]);
  const headSha = node.headRefOid?.trim() || commitShas[0];
  const lifecycleState = deriveLifecycleState(shaped);
  const mergeQueue = readGraphqlMergeQueue(node, lifecycleState);
  const allowedMergeMethods = readAllowedMergeMethods(node.baseRepository);
  const viewerCanMerge = readGithubViewerCanMerge(node.baseRepository);
  const mergeProtectionBlocked = lifecycleState === "open"
    && (node.mergeStateStatus === "BLOCKED" || node.mergeStateStatus === "BEHIND")
    ? true : undefined;
  const viewerCanMergeAsAdmin = typeof node.viewerCanMergeAsAdmin === "boolean"
    ? node.viewerCanMergeAsAdmin : undefined;
  const githubStack = readGithubStack(node);
  // The poll already carries the queue setting, so a merge in this
  // repository learns about its queue without a request of its own.
  if (node.isMergeQueueEnabled === true && node.url) {
    const ref = parsePrRefFromUrl(node.url);
    if (ref) noteMergeQueueRepository(normalizeGithubHost(ref.host), ref.owner, ref.repo);
  }

  return {
    ...resolvePullRequestIdentity({
      provider: parsePullRequestProvider(node.url),
      number: node.number,
      org: node.headRepositoryOwner?.login ?? "",
      repo: node.headRepository?.name ?? "",
      url: node.url,
    }),
    ...(node.title?.trim() ? { title: node.title.trim() } : {}),
    ...readGraphqlLabels(node.labels),
    ...(node.baseRefOid ? { baseSha: node.baseRefOid } : {}),
    ...(node.baseRefName?.trim() ? { baseRefName: node.baseRefName.trim() } : {}),
    ...(node.headRefName?.trim() ? { headRefName: node.headRefName.trim() } : {}),
    state: checkState,
    checkState,
    ...(checksStillRunning ? { checksStillRunning: true } : {}),
    ...(skippedOnly && checkState === "passing" ? { checksAllSkipped: true as const } : {}),
    ...(failedCheckUrl ? { failedCheckUrl } : {}),
    lifecycleState,
    reviewState: deriveReviewState(shaped),
    mergeState: deriveMergeState(shaped),
    ...(mergeQueue ? { mergeQueue } : {}),
    ...(allowedMergeMethods ? { allowedMergeMethods } : {}),
    ...(viewerCanMerge !== undefined ? { viewerCanMerge } : {}),
    ...(mergeProtectionBlocked ? { mergeProtectionBlocked } : {}),
    ...(viewerCanMergeAsAdmin !== undefined ? { viewerCanMergeAsAdmin } : {}),
    ...(githubStack ? { githubStack } : {}),
    ...(headSha ? { headSha } : {}),
    ...(commitShas.length > 0 ? { commitShas } : {}),
    ...readPrCount(node.additions, "additions"),
    ...readPrCount(node.deletions, "deletions"),
    ...readPrCount(node.changedFiles, "changedFiles"),
    ...readPrCount(node.commits?.totalCount, "commitCount"),
    ...readPrTimestamp(node.createdAt, "createdAt"),
    ...readPrTimestamp(node.mergedAt, "mergedAt"),
    ...readPrTimestamp(node.closedAt, "closedAt"),
    url: node.url,
  };
}

/**
 * Label names when the query asked for them, sorted so a reorder is not a
 * change. Absent when it did not ask: unread, not "no labels".
 */
function readGraphqlLabels(labels: GraphqlPrNode["labels"]): { labels?: string[] } {
  if (!labels) return {};
  const names = (labels.nodes ?? [])
    .map((node) => node?.name?.trim())
    .filter((name): name is string => Boolean(name))
    .sort();
  return { labels: names };
}

/**
 * The repository's merge buttons, in the to-do card's order. Only a setting
 * GitHub answered counts: a missing one leaves the list unknown, not empty.
 */
function readAllowedMergeMethods(
  repository: GraphqlPrNode["baseRepository"],
): PrMergeMethod[] | undefined {
  const squash = repository?.squashMergeAllowed;
  const rebase = repository?.rebaseMergeAllowed;
  const merge = repository?.mergeCommitAllowed;
  if (typeof squash !== "boolean" || typeof rebase !== "boolean" || typeof merge !== "boolean") {
    return undefined;
  }
  const allowed: PrMergeMethod[] = [
    ...(squash ? ["squash" as const] : []),
    ...(rebase ? ["rebase" as const] : []),
    ...(merge ? ["merge" as const] : []),
  ];
  return allowed.length > 0 ? allowed : undefined;
}

/**
 * Whether the authenticated viewer has write permission on the PR's base
 * repository. Absent or null leaves permission unknown (never falsely locks
 * out a merge when a token or older host omits it).
 */
function readGithubViewerCanMerge(
  repository: GraphqlPrNode["baseRepository"],
): boolean | undefined {
  const permission = repository?.viewerPermission;
  if (permission === "ADMIN" || permission === "MAINTAIN" || permission === "WRITE") {
    return true;
  }
  if (permission === "READ" || permission === "TRIAGE") {
    return false;
  }
  return undefined;
}

/** The PR's layer in a GitHub stack, only when GitHub answered all three numbers coherently. */
function readGithubStack(node: GraphqlPrNode): PrGithubStack | undefined {
  const number = node.stack?.number;
  const size = node.stack?.size;
  const position = node.stackEntry?.position;
  if (!Number.isSafeInteger(number) || !Number.isSafeInteger(size) || !Number.isSafeInteger(position)) return undefined;
  if (number! < 1 || position! < 1 || position! > size!) return undefined;
  return { number: number!, position: position!, size: size! };
}

function readGraphqlMergeQueue(
  node: GraphqlPrNode,
  lifecycle: PrLifecycleState,
): PrMergeQueueStatus | undefined {
  const last = node.queueEvents?.nodes?.filter((event) => event !== null).at(-1);
  const type = last?.__typename === "AddedToMergeQueueEvent"
    ? "added"
    : last?.__typename === "RemovedFromMergeQueueEvent" ? "removed" : undefined;
  return githubMergeQueueStatus({
    lifecycle,
    enabled: node.isMergeQueueEnabled === true,
    entry: node.mergeQueueEntry ?? null,
    lastEvent: type ? { type, createdAt: last?.createdAt ?? null, reason: last?.reason ?? null } : null,
  });
}

/**
 * Carry a hover-card count only when the provider actually answered with one.
 * A key left off means "not known" everywhere downstream; writing `0` instead
 * would claim a PR changes nothing, which is a different (and usually false)
 * statement.
 */
function readPrCount<K extends string>(
  value: number | null | undefined,
  key: K,
): Partial<Record<K, number>> {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    return {};
  }
  return { [key]: Math.trunc(value) } as Record<K, number>;
}

/** Same contract as `readPrCount`, converting ISO-8601 to epoch milliseconds. */
function readPrTimestamp<K extends string>(
  value: string | null | undefined,
  key: K,
): Partial<Record<K, number>> {
  if (!value) {
    return {};
  }
  const parsed = Date.parse(value);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    return {};
  }
  return { [key]: parsed } as Record<K, number>;
}

function getHeadCommit(node: GraphqlPrNode): GraphqlCommit | undefined {
  return node.commits?.nodes?.[0]?.commit ?? undefined;
}

function readCheckContexts(
  page: GraphqlStatusContextPage | null | undefined,
): GraphqlCheckContext[] | undefined {
  const nodes = page?.nodes;
  return nodes?.filter(
    (context): context is GraphqlCheckContext => context !== null,
  );
}

/**
 * Compute how long to wait before retrying, or `null` to give up.
 *
 * Mirrors the semantics PwrGit settled on rather than pulling in
 * `@octokit/plugin-retry` + `@octokit/plugin-throttling`, which drag a
 * `bottleneck` transitive dependency into the tree for behavior we need ~40
 * lines of to express.
 */
export function retryDelayMs(error: unknown, attempt: number): number | null {
  const status = readErrorStatus(error);
  const headers = readErrorHeaders(error);

  // GitHub told us exactly how long to wait (secondary rate limit, usually).
  const retryAfter = Number(headers["retry-after"]);
  if (Number.isFinite(retryAfter) && retryAfter > 0) {
    return clampBackoff(retryAfter * 1000);
  }

  // Primary rate limit exhausted: wait for the reset, not a blind backoff.
  if (
    (status === 403 || status === 429)
    && headers["x-ratelimit-remaining"] === "0"
  ) {
    const resetSeconds = Number(headers["x-ratelimit-reset"]);
    if (Number.isFinite(resetSeconds) && resetSeconds > 0) {
      return clampBackoff(resetSeconds * 1000 - Date.now());
    }
  }

  // Transient: too-many-requests, server errors, or a transport failure with no
  // status at all (DNS, socket reset, offline).
  if (status === 429 || status === undefined || status >= 500) {
    return clampBackoff(1000 * 2 ** Math.max(0, attempt - 1));
  }

  // 401 / 403-without-rate-limit / 404 / 422 — retrying cannot help.
  return null;
}

function clampBackoff(ms: number): number {
  if (!Number.isFinite(ms)) return 0;
  return Math.min(Math.max(ms, 0), MAX_BACKOFF_MS);
}

function readErrorStatus(error: unknown): number | undefined {
  const status = (error as { status?: unknown } | null)?.status;
  return typeof status === "number" ? status : undefined;
}

/**
 * True when the request got no answer from GitHub. Octokit reports these as
 * status 500, so only the missing response tells them from a server error.
 */
function isTransportFailure(error: unknown): boolean {
  const candidate = error as
    | { response?: unknown; headers?: unknown; errors?: unknown }
    | null
    | undefined;
  return !candidate?.response && !candidate?.headers && !candidate?.errors;
}

/**
 * Classify a retryable GitHub GraphQL failure into one of three content-free
 * causes: dropped connection / unreachable, rate limit, or server error.
 * Transport failures are checked first because Octokit stamps them status 500.
 */
export function classifyGithubPollingFailure(error: unknown): GithubSlowModeFailureKind {
  if (isTransportFailure(error)) {
    return "unreachable";
  }
  const status = readErrorStatus(error);
  const headers = readErrorHeaders(error);
  if (status === 429) {
    return "rate_limited";
  }
  if (status === 403 && headers["x-ratelimit-remaining"] === "0") {
    return "rate_limited";
  }
  if (status !== undefined && status >= 500) {
    return "server_error";
  }
  const retryAfter = Number(headers["retry-after"]);
  if (Number.isFinite(retryAfter) && retryAfter > 0) {
    return "rate_limited";
  }
  return status === undefined ? "unreachable" : "server_error";
}

function githubHostKind(host: string): GithubHostKind {
  return normalizeGithubHost(host) === "github.com" ? "github.com" : "github_enterprise";
}

function readErrorHeaders(error: unknown): Record<string, string> {
  const candidate = error as
    | {
      headers?: Record<string, string>;
      response?: { headers?: Record<string, string> };
    }
    | null;
  const headers = candidate?.headers ?? candidate?.response?.headers ?? {};
  const normalized: Record<string, string> = {};
  for (const [key, value] of Object.entries(headers)) {
    normalized[key.toLowerCase()] = String(value);
  }
  return normalized;
}

function githubSamlEnforcementAliasIndexes(
  error: unknown,
  refCount: number,
  partial?: Record<string, unknown>,
): number[] {
  const entries = (
    error as { errors?: Array<{ message?: unknown; path?: unknown[] }> } | null
  )?.errors ?? [];
  const matching = entries.filter(
    (entry) =>
      typeof entry.message === "string"
      && isGithubOrganizationSamlEnforcementMessage(entry.message),
  );
  const indexes = new Set<number>();
  for (const entry of matching) {
    const alias = entry.path?.[0];
    const match = typeof alias === "string" ? alias.match(/^r(\d+)$/) : null;
    if (match) {
      const index = Number.parseInt(match[1]!, 10);
      if (index >= 0 && index < refCount) {
        indexes.add(index);
      }
    }
  }
  if (indexes.size > 0) {
    return [...indexes];
  }
  const message = error instanceof Error ? error.message : String(error);
  if (
    matching.length === 0
    && !isGithubOrganizationSamlEnforcementMessage(message)
  ) {
    return [];
  }
  return Array.from({ length: refCount }, (_, index) => index).filter(
    (index) => !partial || !partial[`r${index}`],
  );
}

export function isGithubOrganizationSamlEnforcementMessage(
  message: string,
): boolean {
  return /resource protected by organization saml enforcement/i.test(message);
}

export type GithubGraphqlPrClientOptions = {
  /** Override the GraphQL transport — tests inject canned responses. */
  request?: (
    query: string,
    variables: Record<string, string | number>,
    host?: string,
  ) => Promise<unknown>;
  /** Override token acquisition — tests inject a fixed token. */
  getToken?: (host?: string) => Promise<string | null>;
  /** Read the desktop's configured gh command without coupling this module to Electron. */
  getConfiguredGhCommand?: () => string | undefined;
  /** Override the retry sleep — tests make backoff instant. */
  sleep?: (ms: number) => Promise<void>;
  /** Override the cooldown clock for deterministic tests. */
  now?: () => number;
  batchSize?: number;
  onRepositoryAccess?: (event: GithubRepositoryAccessEvent) => void;
  onAuthenticationFailure?: (event: GithubAuthenticationFailureEvent) => void;
  /** Fired whenever a host enters an outage, changes outage reason, or recovers. */
  onOutageStateChange?: (outages: PullRequestHostOutage[]) => void;
  /** Content-free polling/slow-mode telemetry sink; defaults to the installed OTLP recorder. */
  onTelemetry?: (event: GithubPollingTelemetryEvent) => void;
};

export type GithubRepositoryAccessEvent = {
  host?: string;
  branch?: string;
  owner: string;
  repo: string;
  status: "available" | "saml-enforced";
};

export type GithubAuthenticationFailureEvent = {
  host?: string;
  detail?: string;
  reason: "token-command-failed" | "token-unavailable";
};

export type GithubHostCooldown = {
  until: number;
  /** The last request got no answer at all, so the network is the likely cause. */
  unanswered: boolean;
};

type HostClientState = {
  tokenCache?: { token: string; fetchedAt: number; account?: string };
  /** Failed cycles GitHub answered (rate limit, server error). */
  consecutiveRetryableFailures: number;
  /** Failed cycles that got no answer since GitHub last answered. */
  consecutiveTransportFailures: number;
  failureBackoffUntil: number;
  /**
   * Advances whenever slow mode starts, lengthens or ends. A request that
   * began under an older value overlapped that change, so its failure is part
   * of the same outage and must not lengthen the wait again.
   */
  outageEpoch: number;
  /**
   * Steady outage record for UI notices: starts at the first failed request
   * cycle and ends only on `recordRequestSuccess`, so retries and reconnect
   * probes do not flicker the notice off between attempts.
   */
  outage?: {
    reason: GithubSlowModeFailureKind;
    startedAt: number;
  };
  reconnectBypassAvailable: boolean;
  lastNetworkReconnectAt: number;
  repositoryNameTokenRetryAt: number;
};

function groupByGithubHost<T extends { host?: string }>(refs: T[]): Map<string, T[]> {
  const byHost = new Map<string, T[]>();
  for (const ref of refs) {
    const host = normalizeGithubHost(ref.host);
    const list = byHost.get(host);
    if (list) list.push(ref);
    else byHost.set(host, [ref]);
  }
  return byHost;
}

export class GithubGraphqlPrClient {
  private readonly requestOverride: GithubGraphqlPrClientOptions["request"];
  private readonly getTokenOverride: GithubGraphqlPrClientOptions["getToken"];
  private readonly getConfiguredGhCommand:
    | NonNullable<GithubGraphqlPrClientOptions["getConfiguredGhCommand"]>
    | undefined;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly now: () => number;
  private readonly batchSize: number;
  private readonly onRepositoryAccess:
    | NonNullable<GithubGraphqlPrClientOptions["onRepositoryAccess"]>
    | undefined;
  private readonly onAuthenticationFailure:
    | NonNullable<GithubGraphqlPrClientOptions["onAuthenticationFailure"]>
    | undefined;
  private readonly onOutageStateChange:
    | NonNullable<GithubGraphqlPrClientOptions["onOutageStateChange"]>
    | undefined;
  private readonly onTelemetry:
    | NonNullable<GithubGraphqlPrClientOptions["onTelemetry"]>
    | undefined;
  private readonly hostStates = new Map<string, HostClientState>();
  private readonly repositoryNameLookups = new Map<string, Promise<void>>();

  constructor(options: GithubGraphqlPrClientOptions = {}) {
    this.requestOverride = options.request;
    this.getTokenOverride = options.getToken;
    this.getConfiguredGhCommand = options.getConfiguredGhCommand;
    this.sleep =
      options.sleep
      ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
    this.now = options.now ?? (() => Date.now());
    this.batchSize = Math.max(1, options.batchSize ?? GITHUB_PR_BATCH_SIZE);
    this.onRepositoryAccess = options.onRepositoryAccess;
    this.onAuthenticationFailure = options.onAuthenticationFailure;
    this.onOutageStateChange = options.onOutageStateChange;
    this.onTelemetry = options.onTelemetry;
  }

  private stateForHost(host: string): HostClientState {
    const key = normalizeGithubHost(host);
    let state = this.hostStates.get(key);
    if (!state) {
      state = {
        consecutiveRetryableFailures: 0,
        consecutiveTransportFailures: 0,
        failureBackoffUntil: 0,
        outageEpoch: 0,
        reconnectBypassAvailable: false,
        lastNetworkReconnectAt: Number.NEGATIVE_INFINITY,
        repositoryNameTokenRetryAt: Number.NEGATIVE_INFINITY,
      };
      this.hostStates.set(key, state);
    }
    return state;
  }

  /** Force the next request to re-mint a token (e.g. after `gh auth login`). */
  invalidateToken(host?: string): void {
    if (host) {
      const state = this.hostStates.get(normalizeGithubHost(host));
      if (state) state.tokenCache = undefined;
      return;
    }
    for (const state of this.hostStates.values()) {
      state.tokenCache = undefined;
    }
  }

  /**
   * The host's current cooldown, or undefined when it may be asked now. Lets
   * callers hold work back instead of spending a poll on a skipped read.
   * `unanswered` tells a dropped connection from an error GitHub sent.
   */
  getCooldown(host?: string): GithubHostCooldown | undefined {
    const state = this.hostStates.get(normalizeGithubHost(host));
    if (!state || state.reconnectBypassAvailable) return undefined;
    const remainingMs = this.cooldownRemainingMs(state);
    return remainingMs > 0
      ? { until: this.now() + remainingMs, unanswered: state.consecutiveTransportFailures > 0 }
      : undefined;
  }

  /**
   * Steady outage state for `host`, or undefined when healthy. Unlike
   * `getCooldown()`, this remains active across retry windows and reconnect
   * probes until a real GitHub response clears it.
   */
  getHostOutage(host?: string): PullRequestHostOutage | undefined {
    const canonical = normalizeGithubHost(host);
    const outage = this.hostStates.get(canonical)?.outage;
    return outage ? { host: canonical, reason: outage.reason, startedAt: outage.startedAt } : undefined;
  }

  /** Every GitHub host currently in an outage. */
  getActiveOutages(): PullRequestHostOutage[] {
    const outages: PullRequestHostOutage[] = [];
    for (const [host, state] of this.hostStates.entries()) {
      if (state.outage) {
        outages.push({ host, reason: state.outage.reason, startedAt: state.outage.startedAt });
      }
    }
    return outages;
  }

  /** No cooldown is ever set longer than the maximum; more means the clock went back. */
  private cooldownRemainingMs(state: HostClientState): number {
    const remainingMs = state.failureBackoffUntil - this.now();
    return remainingMs > MAX_FAILURE_BACKOFF_MS ? 0 : Math.max(0, remainingMs);
  }

  /**
   * One attempt is enough to learn whether a silent host is back. Each costs a
   * full connect timeout, and the poller waits for it before serving any other
   * host. A reconnect probe keeps its retries: the network may still be settling.
   */
  private maxAttempts(host: string, bypassFailureBackoff: boolean): number {
    return !bypassFailureBackoff && this.stateForHost(host).consecutiveTransportFailures > 0
      ? 1
      : MAX_RETRIES;
  }

  /**
   * Preserve one slow-mode bypass for whichever GitHub lookup runs next.
   * Returns false when another renderer already reported the same transition.
   */
  noteNetworkReconnect(): boolean {
    const now = this.now();
    // Ensure github.com has a state entry even before its first request.
    const defaultState = this.stateForHost("github.com");
    if (now - defaultState.lastNetworkReconnectAt < GITHUB_RECONNECT_DEDUP_MS) {
      return false;
    }
    for (const state of this.hostStates.values()) {
      state.lastNetworkReconnectAt = now;
      state.reconnectBypassAvailable = true;
    }
    return true;
  }

  /**
   * Fetch the current status of every ref, batching across repos per host.
   *
   * Best-effort by design: a batch that fails after retries contributes nothing
   * rather than failing the sweep, and a single bad alias inside an otherwise
   * good batch (repo renamed, PR deleted, no access) is skipped while its
   * siblings are kept. The poller's job is freshness, not transactional
   * correctness — a stale chip beats a crashed sweep.
   */
  async fetchPullRequests(refs: PrRef[]): Promise<PrSummary[]> {
    return await this.fetchPullRequestsWithBackoffPolicy(refs, false);
  }

  /**
   * Allow the first batch through slow mode after Chromium reports that a
   * network interface came back. The request still uses the normal retry
   * ceiling; only a real GitHub response clears the accumulated failure state.
   */
  async fetchPullRequestsAfterReconnect(refs: PrRef[]): Promise<PrSummary[]> {
    return await this.fetchPullRequestsWithBackoffPolicy(refs, true);
  }

  private async fetchPullRequestsWithBackoffPolicy(
    refs: PrRef[],
    requireReconnectBypass: boolean,
  ): Promise<PrSummary[]> {
    if (refs.length === 0) {
      return [];
    }
    const results: PrSummary[] = [];
    for (const [host, hostRefs] of groupByGithubHost(refs)) {
      const state = this.stateForHost(host);
      const bypassFailureBackoff = this.consumeReconnectBypass(host);
      if (requireReconnectBypass && !bypassFailureBackoff) {
        continue;
      }
      if (!bypassFailureBackoff && this.deferForFailureBackoff(host, "PR poll", "pr_poll")) {
        continue;
      }
      const token = await this.resolveToken(host);
      if (!token) {
        state.reconnectBypassAvailable ||= bypassFailureBackoff;
        this.emitPollTelemetry(host, "pr_poll", "no_token");
        graphqlLog.debug("skipping PR poll: no GitHub token from gh", { host });
        continue;
      }

      let bypassNextBatchBackoff = bypassFailureBackoff;
      for (const batch of chunk(hostRefs, this.batchSize)) {
        const prs = await this.fetchBatch(batch, token, host, bypassNextBatchBackoff);
        bypassNextBatchBackoff = false;
        results.push(...prs);
      }
    }
    return results;
  }

  /**
   * Read the merge details of one terminal PR. Returns undefined when GitHub
   * gave no answer (no token, slow mode, request failure, no access); the
   * caller then reports what cached status knows.
   */
  async fetchPullRequestTerminalDetails(
    ref: PrRef,
  ): Promise<GithubTerminalNode | undefined> {
    const host = normalizeGithubHost(ref.host);
    const token = await this.resolveToken(host);
    if (!token) {
      this.emitPollTelemetry(host, "terminal_details", "no_token");
      return undefined;
    }
    const data = await this.runBatchQuery(
      {
        query: PR_TERMINAL_DETAILS_QUERY,
        variables: { owner: ref.owner, name: ref.repo, number: ref.number },
      },
      token,
      host,
      1,
      [ref],
      false,
      "terminal_details",
    );
    const repository = data?.repository as
      | { pullRequest?: GithubTerminalNode | null }
      | null
      | undefined;
    return repository?.pullRequest ?? undefined;
  }

  /**
   * Look up PRs by head branch, batched across repos.
   *
   * Returns a map keyed by `branchRefKey`. A key is present ONLY when GitHub
   * actually answered for that branch — an empty array then means an
   * authoritative "this branch has no PRs". A missing key means we don't know
   * (batch failed, repo inaccessible), and the caller must retain prior state
   * rather than record a false negative. That distinction is the whole contract
   * here: conflating the two would let one failed request blank out every chip.
   */
  async fetchPullRequestsForBranches(
    refs: BranchRef[],
  ): Promise<Map<string, PrSummary[]>> {
    return this.fetchAliasedPullRequestLists({
      refs,
      label: "branch PR lookup",
      telemetryOperation: "branch_lookup",
      buildQuery: buildBranchPrQuery,
      keyFor: branchRefKey,
      readNodes: (repository) =>
        (repository as { pullRequests?: { nodes?: (GraphqlPrNode | null)[] | null } | null })
          .pullRequests?.nodes,
    });
  }

  /**
   * Look up the PRs associated with each commit, batched across repos. Same
   * keyed contract as `fetchPullRequestsForBranches`, keyed by `commitRefKey`.
   */
  async fetchPullRequestsForCommits(
    refs: CommitRef[],
  ): Promise<Map<string, PrSummary[]>> {
    return this.fetchAliasedPullRequestLists({
      refs,
      label: "commit PR lookup",
      telemetryOperation: "commit_lookup",
      buildQuery: buildCommitPrQuery,
      keyFor: commitRefKey,
      readNodes: (repository) =>
        (repository as {
          object?: { associatedPullRequests?: { nodes?: (GraphqlPrNode | null)[] | null } | null } | null;
        }).object?.associatedPullRequests?.nodes,
    });
  }

  /**
   * Ask GitHub what each repository is called now, for the ones it has not
   * answered since launch. Records answers only; a repository GitHub could not
   * answer for stays unknown, and callers must treat that as inconclusive.
   * Concurrent callers share one request per repository, and a missing token
   * is not retried for a minute: one refresh can repair several PR lists.
   */
  async resolveRepositoryNames(
    refs: Array<Pick<BranchRef, "host" | "owner" | "repo">>,
  ): Promise<void> {
    const waits: Promise<void>[] = [];
    const unknownByHost = new Map<string, Map<string, Pick<BranchRef, "host" | "owner" | "repo">>>();
    for (const ref of refs) {
      const host = normalizeGithubHost(ref.host);
      if (hasForgeRepositoryName({ host, ...ref })) continue;
      const key = `${host}/${ref.owner}/${ref.repo}`.toLowerCase();
      const pending = this.repositoryNameLookups.get(key);
      if (pending) {
        waits.push(pending);
      } else {
        let hostUnknown = unknownByHost.get(host);
        if (!hostUnknown) {
          hostUnknown = new Map();
          unknownByHost.set(host, hostUnknown);
        }
        hostUnknown.set(key, { ...ref, host });
      }
    }
    for (const [host, unknown] of unknownByHost) {
      const state = this.stateForHost(host);
      if (unknown.size > 0 && this.now() >= state.repositoryNameTokenRetryAt) {
        const lookup = this.lookUpRepositoryNames(host, [...unknown.values()]);
        for (const key of unknown.keys()) this.repositoryNameLookups.set(key, lookup);
        waits.push(lookup.finally(() => {
          for (const key of unknown.keys()) {
            if (this.repositoryNameLookups.get(key) === lookup) this.repositoryNameLookups.delete(key);
          }
        }));
      }
    }
    await Promise.all(waits);
  }

  private async lookUpRepositoryNames(
    host: string,
    refs: Array<Pick<BranchRef, "host" | "owner" | "repo">>,
  ): Promise<void> {
    if (this.deferForFailureBackoff(host, "repository name lookup", "repository_names")) {
      return;
    }
    const token = await this.resolveToken(host);
    if (!token) {
      this.stateForHost(host).repositoryNameTokenRetryAt = this.now() + REPOSITORY_NAME_TOKEN_RETRY_MS;
      this.emitPollTelemetry(host, "repository_names", "no_token");
      graphqlLog.debug("skipping repository name lookup: no GitHub token from gh", { host });
      return;
    }
    for (const batch of chunk(refs, this.batchSize)) {
      const data = await this.runBatchQuery(
        buildRepositoryNameQuery(batch),
        token,
        host,
        batch.length,
        batch,
        false,
        "repository_names",
      );
      if (!data) continue;
      batch.forEach((ref, index) => {
        const repository = data[`r${index}`];
        if (repository && typeof repository === "object") {
          recordAnsweredRepositoryName(ref, repository);
        } else if (repository === null) {
          // GitHub answered and knows no repository by this name (deleted, or
          // no access). It names no other repository either, so the remote's
          // own name is all there is to match.
          recordForgeRepositoryName({ host, ...ref }, `${ref.owner}/${ref.repo}`);
        }
      });
    }
  }

  private async fetchAliasedPullRequestLists<R extends Pick<BranchRef, "host" | "owner" | "repo">>(params: {
    refs: R[];
    label: string;
    telemetryOperation: GithubPollingOperation;
    buildQuery: (refs: R[]) => { query: string; variables: Record<string, string | number> };
    keyFor: (ref: R) => string;
    readNodes: (repository: object) => (GraphqlPrNode | null)[] | null | undefined;
  }): Promise<Map<string, PrSummary[]>> {
    const { refs } = params;
    const results = new Map<string, PrSummary[]>();
    if (refs.length === 0) {
      return results;
    }
    for (const [host, hostRefs] of groupByGithubHost(refs)) {
      const state = this.stateForHost(host);
      const bypassFailureBackoff = this.consumeReconnectBypass(host);
      if (
        !bypassFailureBackoff
        && this.deferForFailureBackoff(host, params.label, params.telemetryOperation)
      ) {
        continue;
      }
      const token = await this.resolveToken(host);
      if (!token) {
        state.reconnectBypassAvailable ||= bypassFailureBackoff;
        this.emitPollTelemetry(host, params.telemetryOperation, "no_token");
        graphqlLog.debug(`skipping ${params.label}: no GitHub token from gh`, { host });
        continue;
      }

      let bypassNextBatchBackoff = bypassFailureBackoff;
      for (const batch of chunk(hostRefs, this.batchSize)) {
        const data = await this.runBatchQuery(
          params.buildQuery(batch),
          token,
          host,
          batch.length,
          batch,
          bypassNextBatchBackoff,
          params.telemetryOperation,
        );
        bypassNextBatchBackoff = false;
        if (!data) {
          continue;
        }
        const answers = batch.map((ref, index) => {
          const repository = data[`r${index}`] as object | null | undefined;
          return {
            ref,
            repository,
            nodes: ((repository ? params.readNodes(repository) : undefined) ?? []).filter(
              (node): node is GraphqlPrNode => Boolean(node),
            ),
          };
        });
        answers.forEach(({ ref, repository }) => {
          if (repository) {
            this.notifyRepositoryAccess(ref, "available");
            recordAnsweredRepositoryName(ref, repository);
          }
        });
        const checkResolutions = await this.resolveCheckContexts(
          answers.flatMap((answer) => answer.nodes),
          token,
          host,
        );
        answers.forEach(({ ref, repository, nodes }) => {
          if (!repository || nodes.some((node) => !checkResolutions.has(node))) {
            // An unresolved alias or context page is not an authoritative answer;
            // leave the key absent so callers retain prior state.
            return;
          }
          results.set(
            params.keyFor(ref),
            nodes.map((node) =>
              mapGraphqlPrNode(node, checkResolutions.get(node)!, this.now())
            ),
          );
        });
      }
    }
    return results;
  }

  /**
   * Resolve each PR's running state and first failed destination without
   * treating the first context page as terminal. A failed follow-up page leaves
   * that PR unresolved so callers retain the last known status.
   */
  private async resolveCheckContexts(
    nodes: GraphqlPrNode[],
    token: string,
    host: string,
  ): Promise<Map<GraphqlPrNode, PrCheckResolution>> {
    const resolved = new Map<GraphqlPrNode, PrCheckResolution>();
    const pendingNodes = new Map<GraphqlPrNode, string>();
    const pendingByCommitId = new Map<string, StatusContextPageRef>();
    const failedCheckUrlByCommitId = new Map<string, string>();
    const seenCursorsByCommitId = new Map<string, Set<string>>();

    const queueNextPage = (commitId: string, cursor: string): boolean => {
      if (pendingByCommitId.has(commitId)) {
        return true;
      }
      const seen = seenCursorsByCommitId.get(commitId) ?? new Set<string>();
      if (seen.has(cursor)) {
        return false;
      }
      seen.add(cursor);
      seenCursorsByCommitId.set(commitId, seen);
      pendingByCommitId.set(commitId, { commitId, cursor });
      return true;
    };

    for (const node of nodes) {
      const headCommit = getHeadCommit(node);
      const rollup = headCommit?.statusCheckRollup;
      if (!rollup) {
        resolved.set(node, { checksStillRunning: false });
        continue;
      }
      const contexts = readCheckContexts(rollup.contexts);
      if (!contexts) {
        continue;
      }
      const failedCheckUrl = findFailedCheckUrl(contexts);
      const commitId = headCommit?.id?.trim();
      if (commitId && failedCheckUrl) {
        failedCheckUrlByCommitId.set(commitId, failedCheckUrl);
      }
      if (hasChecksStillRunning(contexts)) {
        resolved.set(node, {
          checksStillRunning: true,
          ...(failedCheckUrl ? { failedCheckUrl } : {}),
        });
        continue;
      }
      const pageInfo = rollup.contexts?.pageInfo;
      if (pageInfo?.hasNextPage === false) {
        resolved.set(node, {
          checksStillRunning: false,
          ...(failedCheckUrl ? { failedCheckUrl } : {}),
        });
        continue;
      }
      const cursor = pageInfo?.endCursor?.trim();
      if (
        pageInfo?.hasNextPage === true
        && commitId
        && cursor
        && queueNextPage(commitId, cursor)
      ) {
        pendingNodes.set(node, commitId);
      }
    }

    const completedByCommitId = new Map<string, PrCheckResolution>();
    while (pendingByCommitId.size > 0) {
      const pending = [...pendingByCommitId.values()];
      pendingByCommitId.clear();
      for (const batch of chunk(pending, this.batchSize)) {
        const data = await this.runBatchQuery(
          buildBatchedStatusContextQuery(batch),
          token,
          host,
          batch.length,
          undefined,
          false,
          "status_contexts",
        );
        if (!data) {
          continue;
        }
        batch.forEach((ref, index) => {
          const page = (data[`r${index}`] as GraphqlCommit | null | undefined)
            ?.statusCheckRollup?.contexts;
          const contexts = readCheckContexts(page);
          if (!contexts) {
            return;
          }
          const failedCheckUrl =
            failedCheckUrlByCommitId.get(ref.commitId)
            ?? findFailedCheckUrl(contexts);
          if (failedCheckUrl) {
            failedCheckUrlByCommitId.set(ref.commitId, failedCheckUrl);
          }
          if (hasChecksStillRunning(contexts)) {
            completedByCommitId.set(ref.commitId, {
              checksStillRunning: true,
              ...(failedCheckUrl ? { failedCheckUrl } : {}),
            });
            return;
          }
          const pageInfo = page?.pageInfo;
          if (pageInfo?.hasNextPage === false) {
            completedByCommitId.set(ref.commitId, {
              checksStillRunning: false,
              ...(failedCheckUrl ? { failedCheckUrl } : {}),
            });
            return;
          }
          const cursor = pageInfo?.endCursor?.trim();
          if (pageInfo?.hasNextPage === true && cursor) {
            queueNextPage(ref.commitId, cursor);
          }
        });
      }
    }

    for (const [node, commitId] of pendingNodes) {
      if (completedByCommitId.has(commitId)) {
        resolved.set(node, completedByCommitId.get(commitId)!);
      }
    }

    if (resolved.size < nodes.length) {
      graphqlLog.debug("PR status context pagination incomplete; retaining prior state", {
        prCount: nodes.length,
        unresolved: nodes.length - resolved.size,
      });
    }
    return resolved;
  }

  /**
   * Run one aliased document with retry/backoff, salvaging partial data.
   * Returns `undefined` when the batch produced nothing usable.
   */
  private async runBatchQuery(
    built: { query: string; variables: Record<string, string | number> },
    token: string,
    host: string,
    refCount: number,
    repositoryRefs?: Array<Pick<BranchRef, "host" | "owner" | "repo"> & { branch?: string }>,
    bypassFailureBackoff = false,
    telemetryOperation: GithubPollingOperation = "branch_lookup",
  ): Promise<Record<string, unknown> | undefined> {
    if (
      !bypassFailureBackoff
      && this.deferForFailureBackoff(host, "PR batch", telemetryOperation)
    ) {
      return undefined;
    }
    const startedEpoch = this.stateForHost(host).outageEpoch;
    const maxAttempts = this.maxAttempts(host, bypassFailureBackoff);
    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      try {
        const data = (await this.runRequest(
          built.query,
          built.variables,
          token,
          host,
        )) as Record<
          string,
          unknown
        >;
        this.recordRequestSuccess(host);
        this.emitPollTelemetry(host, telemetryOperation, "ok", {
          attempts: attempt,
          ...(bypassFailureBackoff ? { reconnectBypass: true } : {}),
        });
        return data;
      } catch (error) {
        const partial = (error as { data?: Record<string, unknown> } | null)?.data;
        this.notifySamlEnforcement(error, repositoryRefs, partial);
        if (partial) {
          this.recordRequestSuccess(host);
          this.emitPollTelemetry(host, telemetryOperation, "partial", {
            attempts: attempt,
            ...(bypassFailureBackoff ? { reconnectBypass: true } : {}),
          });
          graphqlLog.debug("PR batch returned partial data", {
            host,
            refCount,
            error: error instanceof Error ? error.message : String(error),
          });
          return partial;
        }

        const delay = retryDelayMs(error, attempt);
        if (delay === null || attempt === maxAttempts) {
          const failureKind = delay === null ? "non_retryable" : classifyGithubPollingFailure(error);
          this.emitPollTelemetry(host, telemetryOperation, "error", {
            failureKind,
            attempts: attempt,
            retryable: delay !== null,
            ...(bypassFailureBackoff ? { reconnectBypass: true } : {}),
          });
          const failureBackoff = this.recordRequestCompletion(host, delay, error, startedEpoch);
          graphqlLog.warn("PR batch failed", {
            host,
            refCount,
            attempt,
            retryable: delay !== null,
            ...failureBackoff,
            error: error instanceof Error ? error.message : String(error),
          });
          return undefined;
        }
        await this.sleep(delay);
      }
    }
    return undefined;
  }

  private async fetchBatch(
    refs: PrRef[],
    token: string,
    host: string,
    bypassFailureBackoff = false,
  ): Promise<PrSummary[]> {
    if (
      !bypassFailureBackoff
      && this.deferForFailureBackoff(host, "PR poll batch", "pr_poll")
    ) {
      return [];
    }
    const { query, variables } = buildBatchedPrQuery(refs);

    let data: BatchedPrResponse | undefined;
    const startedEpoch = this.stateForHost(host).outageEpoch;
    const maxAttempts = this.maxAttempts(host, bypassFailureBackoff);
    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      try {
        data = (await this.runRequest(query, variables, token, host)) as BatchedPrResponse;
        this.recordRequestSuccess(host);
        this.emitPollTelemetry(host, "pr_poll", "ok", {
          attempts: attempt,
          ...(bypassFailureBackoff ? { reconnectBypass: true } : {}),
        });
        break;
      } catch (error) {
        // A GraphQL-level error still carries whatever aliases DID resolve.
        // One missing repo must not blank out the other 39 PRs in the batch.
        const partial = (error as { data?: BatchedPrResponse } | null)?.data;
        this.notifySamlEnforcement(error, refs, partial);
        if (partial) {
          this.recordRequestSuccess(host);
          this.emitPollTelemetry(host, "pr_poll", "partial", {
            attempts: attempt,
            ...(bypassFailureBackoff ? { reconnectBypass: true } : {}),
          });
          graphqlLog.debug("PR poll batch returned partial data", {
            host,
            refCount: refs.length,
            error: error instanceof Error ? error.message : String(error),
          });
          data = partial;
          recordNumbersThatAreNotPullRequests(refs, host, partial, error);
          break;
        }

        const delay = retryDelayMs(error, attempt);
        if (delay === null || attempt === maxAttempts) {
          const failureKind = delay === null ? "non_retryable" : classifyGithubPollingFailure(error);
          this.emitPollTelemetry(host, "pr_poll", "error", {
            failureKind,
            attempts: attempt,
            retryable: delay !== null,
            ...(bypassFailureBackoff ? { reconnectBypass: true } : {}),
          });
          const failureBackoff = this.recordRequestCompletion(host, delay, error, startedEpoch);
          graphqlLog.warn("PR poll batch failed", {
            host,
            refCount: refs.length,
            attempt,
            retryable: delay !== null,
            ...failureBackoff,
            error: error instanceof Error ? error.message : String(error),
          });
          return [];
        }
        await this.sleep(delay);
      }
    }

    if (!data) {
      return [];
    }

    const nodes = refs
      .map((_, index) => data![`r${index}`]?.pullRequest)
      .filter((node): node is GraphqlPrNode => Boolean(node));
    refs.forEach((ref, index) => {
      if (data[`r${index}`]) {
        this.notifyRepositoryAccess(ref, "available");
      }
    });
    const checkResolutions = await this.resolveCheckContexts(nodes, token, host);
    const prs: PrSummary[] = [];
    let dropped = 0;
    let incompleteContexts = 0;
    refs.forEach((ref, index) => {
      const node = data[`r${index}`]?.pullRequest;
      if (!node) {
        dropped += 1;
        return;
      }
      if (!checkResolutions.has(node)) {
        incompleteContexts += 1;
        return;
      }
      prs.push(mapGraphqlPrNode(node, checkResolutions.get(node)!, this.now()));
    });

    if (dropped > 0 || incompleteContexts > 0) {
      // Never silently clear a status: an unresolved alias or incomplete
      // context pagination is a coverage gap, so callers keep cached state.
      graphqlLog.debug("PR poll batch skipped incomplete status results", {
        host,
        refCount: refs.length,
        dropped,
        incompleteContexts,
      });
    }
    return prs;
  }

  private deferForFailureBackoff(
    host: string,
    operation: string,
    telemetryOperation: GithubPollingOperation,
  ): boolean {
    const state = this.stateForHost(host);
    const retryInMs = this.cooldownRemainingMs(state);
    if (retryInMs <= 0) {
      return false;
    }
    this.emitPollTelemetry(host, telemetryOperation, "deferred");
    graphqlLog.debug("GitHub request deferred during slow mode", {
      host,
      operation,
      retryInMs,
      consecutiveFailures: state.consecutiveRetryableFailures + state.consecutiveTransportFailures,
    });
    return true;
  }

  private consumeReconnectBypass(host: string): boolean {
    const state = this.stateForHost(host);
    if (!state.reconnectBypassAvailable) {
      return false;
    }
    state.reconnectBypassAvailable = false;
    return true;
  }

  private recordRequestCompletion(
    host: string,
    retryDelay: number | null,
    error: unknown,
    startedEpoch: number,
  ): { backoffMs: number; consecutiveFailures: number } | undefined {
    if (retryDelay === null) {
      // Authentication, permission, and not-found responses prove the network
      // path is working even though retrying that particular request cannot.
      this.recordRequestSuccess(host);
      return undefined;
    }

    const state = this.stateForHost(host);
    const now = this.now();
    const transport = isTransportFailure(error);
    const reason = classifyGithubPollingFailure(error);
    const hadOutage = state.outage !== undefined;
    const previousReason = state.outage?.reason;
    const previousUntil = state.failureBackoffUntil;
    const epochAdvanced = state.outageEpoch === startedEpoch;
    if (epochAdvanced) {
      state.outageEpoch += 1;
      if (transport) {
        state.consecutiveTransportFailures += 1;
      } else {
        // Any answer, even an error, ends a run of unanswered requests.
        state.consecutiveTransportFailures = 0;
        state.consecutiveRetryableFailures += 1;
      }
      const [failures, baseMs, maxMs] = transport
        ? [state.consecutiveTransportFailures, TRANSPORT_BACKOFF_BASE_MS, MAX_TRANSPORT_BACKOFF_MS]
        : [state.consecutiveRetryableFailures, FAILURE_BACKOFF_BASE_MS, MAX_FAILURE_BACKOFF_MS];
      const exponentialDelay = Math.min(baseMs * 2 ** Math.min(failures - 1, 30), maxMs);
      state.failureBackoffUntil = now + Math.max(
        this.cooldownRemainingMs(state),
        retryDelay,
        exponentialDelay,
      );
      state.outage = state.outage
        ? { ...state.outage, reason }
        : { reason, startedAt: now };
    } else if (!transport) {
      // Same outage, but GitHub's own requested wait still has to be honored.
      state.failureBackoffUntil = now + Math.max(this.cooldownRemainingMs(state), retryDelay);
      if (state.outage) {
        state.outage = { ...state.outage, reason };
      } else {
        state.outage = { reason, startedAt: now };
      }
    }
    const backoffMs = this.cooldownRemainingMs(state);
    const consecutiveFailures = state.consecutiveRetryableFailures + state.consecutiveTransportFailures;
    const hostKind = githubHostKind(host);
    if (!hadOutage && state.outage) {
      this.emitTelemetry({
        kind: "slow_mode",
        hostKind,
        transition: "entered",
        failureKind: state.outage.reason,
        waitMs: backoffMs,
        consecutiveFailures,
        activeHosts: this.activeSlowModeHostCount(hostKind),
      });
      this.notifyOutageStateChange();
    } else if (hadOutage && state.outage) {
      if (epochAdvanced || state.failureBackoffUntil > previousUntil) {
        this.emitTelemetry({
          kind: "slow_mode",
          hostKind,
          transition: "extended",
          failureKind: state.outage.reason,
          waitMs: backoffMs,
          consecutiveFailures,
          activeHosts: this.activeSlowModeHostCount(hostKind),
        });
      }
      if (previousReason !== state.outage.reason) {
        this.notifyOutageStateChange();
      }
    }
    return {
      backoffMs,
      consecutiveFailures,
    };
  }

  private recordRequestSuccess(host: string): void {
    const state = this.stateForHost(host);
    state.reconnectBypassAvailable = false;
    const failedCycles = state.consecutiveRetryableFailures + state.consecutiveTransportFailures;
    const previousOutage = state.outage;
    if (failedCycles === 0 && state.failureBackoffUntil === 0 && !previousOutage) {
      return;
    }
    graphqlLog.info("GitHub requests leaving slow mode", {
      host,
      failedCycles,
    });
    state.consecutiveRetryableFailures = 0;
    state.consecutiveTransportFailures = 0;
    state.failureBackoffUntil = 0;
    state.outage = undefined;
    state.outageEpoch += 1;
    if (previousOutage) {
      const hostKind = githubHostKind(host);
      this.emitTelemetry({
        kind: "slow_mode",
        hostKind,
        transition: "exited",
        failureKind: previousOutage.reason,
        durationMs: Math.max(0, this.now() - previousOutage.startedAt),
        failedCycles,
        activeHosts: this.activeSlowModeHostCount(hostKind),
      });
      this.notifyOutageStateChange();
    }
  }

  private activeSlowModeHostCount(hostKind: GithubHostKind): number {
    let count = 0;
    for (const [host, state] of this.hostStates.entries()) {
      if (state.outage && githubHostKind(host) === hostKind) {
        count += 1;
      }
    }
    return count;
  }

  private emitPollTelemetry(
    host: string,
    operation: GithubPollingOperation,
    outcome: Extract<GithubPollingTelemetryEvent, { kind: "poll" }>["outcome"],
    extra?: Omit<Extract<GithubPollingTelemetryEvent, { kind: "poll" }>, "kind" | "hostKind" | "operation" | "outcome">,
  ): void {
    this.emitTelemetry({
      kind: "poll",
      hostKind: githubHostKind(host),
      operation,
      outcome,
      ...extra,
    });
  }

  private emitTelemetry(event: GithubPollingTelemetryEvent): void {
    try {
      if (this.onTelemetry) {
        this.onTelemetry(event);
      } else {
        appObservabilityRecorder?.recordGithubPolling?.(event);
      }
    } catch {
      // Telemetry failures must never disrupt GitHub polling.
    }
  }

  private notifyOutageStateChange(): void {
    if (!this.onOutageStateChange) return;
    try {
      this.onOutageStateChange(this.getActiveOutages());
    } catch (error) {
      graphqlLog.warn("failed to publish GitHub outage state", {
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  private notifySamlEnforcement(
    error: unknown,
    refs:
      | Array<Pick<BranchRef, "host" | "owner" | "repo"> & { branch?: string }>
      | undefined,
    partial?: Record<string, unknown>,
  ): void {
    if (!refs || refs.length === 0) {
      return;
    }
    for (const index of githubSamlEnforcementAliasIndexes(
      error,
      refs.length,
      partial,
    )) {
      const ref = refs[index];
      if (ref) {
        this.notifyRepositoryAccess(ref, "saml-enforced");
      }
    }
  }

  private notifyRepositoryAccess(
    ref: Pick<BranchRef, "host" | "owner" | "repo"> & { branch?: string },
    status: GithubRepositoryAccessEvent["status"],
  ): void {
    try {
      this.onRepositoryAccess?.({
        ...(ref.host ? { host: normalizeGithubHost(ref.host) } : {}),
        branch: ref.branch,
        owner: ref.owner,
        repo: ref.repo,
        status,
      });
    } catch (error) {
      graphqlLog.warn("failed to surface GitHub repository access", {
        owner: ref.owner,
        repo: ref.repo,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  private async runRequest(
    query: string,
    variables: Record<string, string | number>,
    token: string,
    host: string,
  ): Promise<unknown> {
    if (this.requestOverride) {
      return await this.requestOverride(query, variables, host);
    }
    const baseUrl = githubGraphqlBaseUrl(host);
    const client = graphql.defaults({
      ...(baseUrl ? { baseUrl } : {}),
      headers: { authorization: `token ${token}` },
    });
    return await client(query, variables);
  }

  private async resolveToken(host: string): Promise<string | null> {
    const canonicalHost = normalizeGithubHost(host);
    if (this.getTokenOverride) {
      return await this.getTokenOverride(canonicalHost);
    }
    const pinnedLogin = canonicalHost !== "github.com"
      ? (() => {
          try {
            return getDesktopSettingsService().resolveGithubEnterpriseAccount(canonicalHost);
          } catch {
            return undefined;
          }
        })()
      : undefined;
    const state = this.stateForHost(canonicalHost);
    if (
      state.tokenCache
      && state.tokenCache.account === pinnedLogin
      && this.now() - state.tokenCache.fetchedAt < TOKEN_TTL_MS
    ) {
      return state.tokenCache.token;
    }

    // A pinned enterprise login suppresses all environment credentials and
    // unpinned fallback (matching readEnterpriseGithubToken).
    if (pinnedLogin === undefined) {
      // Environment tokens are scoped strictly by host class so a github.com
      // token is never sent to a private GHE host or vice versa.
      const envHost = canonicalForgeHost(process.env.GH_HOST);
      if (canonicalHost === "github.com" && (!envHost || envHost === "github.com")) {
        const envToken = process.env.GH_TOKEN?.trim() || process.env.GITHUB_TOKEN?.trim();
        if (envToken) {
          state.tokenCache = { token: envToken, fetchedAt: this.now(), account: undefined };
          return envToken;
        }
      } else if (canonicalHost !== "github.com" && envHost === canonicalHost) {
        const envToken = isGithubCloudTenancyHost(canonicalHost)
          ? (process.env.GH_TOKEN?.trim() || process.env.GITHUB_TOKEN?.trim())
          : (process.env.GH_ENTERPRISE_TOKEN?.trim() || process.env.GITHUB_ENTERPRISE_TOKEN?.trim());
        if (envToken) {
          state.tokenCache = { token: envToken, fetchedAt: this.now(), account: undefined };
          return envToken;
        }
      }
    }

    try {
      const discovery = await discoverGhCommands({
        configuredCommand: this.getConfiguredGhCommand?.(),
        env: buildPwrAgentChildProcessEnv(process.env),
      });
      const command = discovery.selectedCommand;
      if (!command) {
        this.onAuthenticationFailure?.({ host: canonicalHost, reason: "token-unavailable" });
        return null;
      }
      const cleanEnv = cleanGhAuthEnv(process.env);
      let token: string | null = null;
      if (pinnedLogin !== undefined) {
        if (!isGithubEnterpriseLogin(pinnedLogin)) {
          this.onAuthenticationFailure?.({ host: canonicalHost, reason: "token-unavailable" });
          return null;
        }
        const output = await execFileAsync(
          command,
          ["auth", "token", "--hostname", canonicalHost, "--user", pinnedLogin],
          { env: cleanEnv, timeout: 10_000, encoding: "utf8" },
        ).catch(() => undefined);
        token = output?.stdout.trim() || null;
      } else {
        token = await readGithubAuthToken(command, canonicalHost, async (executable, args) =>
          await execFileAsync(executable, args, {
            env: cleanEnv,
            timeout: 10_000,
            encoding: "utf8",
          }),
        );
      }
      if (!token) {
        this.onAuthenticationFailure?.({ host: canonicalHost, reason: "token-unavailable" });
        return null;
      }
      state.tokenCache = { token, fetchedAt: this.now(), account: pinnedLogin };
      return token;
    } catch (error) {
      // gh missing, or not logged in. The poller simply idles.
      this.onAuthenticationFailure?.({
        host: canonicalHost,
        detail: error instanceof Error ? error.message : String(error),
        reason: "token-command-failed",
      });
      graphqlLog.debug("gh auth token failed", {
        host: canonicalHost,
        error: error instanceof Error ? error.message : String(error),
      });
      return null;
    }
  }
}

/**
 * GitHub numbers issues, PRs and stacks from one sequence, so a PR link can
 * name an issue or a stack. `pullRequest(number)` then answers NOT_FOUND under
 * a repository that resolved. Only that exact pair is evidence: a missing
 * repository, a SAML refusal or an incomplete batch says nothing about the
 * number. The poll still treats the alias as a coverage gap; transcript PR
 * subscriptions read the recorded kind and stop polling it.
 */
export function recordNumbersThatAreNotPullRequests(
  refs: readonly PrRef[],
  host: string,
  data: BatchedPrResponse,
  error: unknown,
): void {
  const errors = (error as { errors?: unknown } | null)?.errors;
  if (!Array.isArray(errors)) return;
  const notFound = new Set<string>();
  for (const entry of errors as Array<{ type?: unknown; path?: unknown } | null>) {
    const path = entry?.path;
    if (entry?.type !== "NOT_FOUND" || !Array.isArray(path) || path.length !== 2 || path[1] !== "pullRequest") continue;
    if (typeof path[0] === "string") notFound.add(path[0]);
  }
  if (!notFound.size) return;
  const kinds = getForgeNumberKinds();
  refs.forEach((ref, index) => {
    const alias = `r${index}`;
    const repository = data[alias];
    if (!notFound.has(alias) || !repository || repository.pullRequest) return;
    kinds.record({ forge: "github", host: normalizeGithubHost(ref.host ?? host), owner: ref.owner, repo: ref.repo, number: ref.number }, "not_pull_request");
  });
}

function chunk<T>(items: T[], size: number): T[][] {
  const batches: T[][] = [];
  for (let index = 0; index < items.length; index += size) {
    batches.push(items.slice(index, index + size));
  }
  return batches;
}
