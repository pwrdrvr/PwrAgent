import { parsePullRequestReferenceUrl, type PullRequestReferenceIdentity } from "./forge-reference";
import { readStackClones } from "../stacks/stack-reader";
import type { ForgeCiClient } from "./forge-ci-client";
import { ForgeReadError } from "./forge-tool-contract";
import {
  assertGithubNativeStackMergeAllowed,
  assertStackMergeBaseUnchanged,
  checkGithubStackMerge,
  githubStackLayersAboveNote,
  recheckDetachedMergeBase,
  type GithubNativeStack,
  type GithubStackMergeCheck,
} from "../stacks/stack-merge-guard";
import type { GithubStackPull } from "../stacks/github-stack-evidence";
import { GITHUB_ASYNC_MERGE_REQUIRED, runGithubAsyncMerge } from "./github-async-merge";
import { describeMergeQueueState } from "@pwragent/shared/pr-merge-queue";
import {
  GITHUB_MERGE_QUEUE_GATE_QUERY,
  type GithubMergeQueueGate,
  parseGithubMergeQueueGate,
  runGithubQueueMerge,
} from "./github-merge-queue";
import { isMergeQueueRepository, mentionsMergeQueue, noteMergeQueueRepository } from "./merge-queue-repositories";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { DesktopGhDiscoverySnapshot } from "@pwragent/shared/contracts/settings";
import type { GhStatus, PrSummary, ThreadPullRequestMergeTarget } from "@pwragent/shared/contracts/navigation";
import type { ThreadTodoMergeMethod } from "@pwragent/shared/contracts/thread-todos";
import { buildPwrAgentChildProcessEnv } from "../child-process-env";
import { getMainLogger } from "../log";
import { discoverGhCommands } from "../settings/gh-discovery";
import { getDesktopSettingsService } from "../settings/desktop-settings-singleton";
import { resolveGitHubReposForDirectory, type GitHubRepoRef } from "./git-remote";
import { getForgeHostRegistry } from "./forge-host-registry";
import { prMatchesSourceRepository } from "./pr-source-repository";
import type { ThreadPullRequestMergeResult } from "./thread-pull-request-merge";
import {
  branchRefKey,
  commitRefKey,
  GithubGraphqlPrClient,
  parsePrRefFromUrl,
} from "./github-graphql-client";

// The PrSummary derivations are shared with the batched GraphQL poller and
// live in `pr-derivations.ts`. Re-exported here because this module was
// their original home and callers/tests import them from this path.
export {
  deriveChipState,
  deriveLifecycleState,
  deriveMergeState,
  deriveReviewState,
  hasChecksStillRunning,
  parseGhPrPayload,
} from "./pr-derivations";
export type { GhCheckRunPayload, GhPrPayload } from "./pr-derivations";

const execFileAsync = promisify(execFile);

type GithubMergeOptions = {
  cwd?: string;
  pullRequest: string;
  method: ThreadTodoMergeMethod;
  thread?: ThreadPullRequestMergeTarget;
  assertCanMerge?: (url: string) => void;
  /** Run after stack/queue preflight, immediately before an automated write. */
  beforeConditionalMerge?: (url: string, queue?: boolean) => Promise<void>;
  checkStackOrder?: boolean;
  /** Optional exact commit SHA required at merge time (enforced via `--match-head-commit` / API `sha`). */
  expectedHeadSha?: string;
  /** Optional merge/squash commit title (forwarded via `--subject` for non-rebase merges). */
  commitTitle?: string;
  /** Optional merge/squash commit body (forwarded via `--body` for non-rebase merges). */
  commitMessage?: string;
  deadlineAt?: number;
  /** Operator explicitly chose to bypass branch protection / required checks (`gh pr merge --admin`). */
  bypassChecks?: boolean;
  /** An explicit operator confirmation backed by a revision-bound Factory plan. */
  confirmedQueue?: {
    stackRead?: ForgeCiClient["requestGithub"];
    refresh: (signal?: AbortSignal) => Promise<{ gate: GithubMergeQueueGate; beforeEnqueue: () => void }>;
  };
  /**
   * The open lower layers of the PR's GitHub stack that the operator saw and
   * chose to merge with it. GitHub's asynchronous merge lands them all; any
   * other open lower layer refuses the merge.
   */
  mergeOpenLayersBelow?: readonly number[];
};

type GithubThreadMergeObserver = (
  thread: ThreadPullRequestMergeTarget,
  url: string,
  run: () => Promise<ThreadPullRequestMergeResult>,
) => Promise<ThreadPullRequestMergeResult>;

let observeThreadMerge: GithubThreadMergeObserver | undefined;

export function setGithubThreadMergeObserver(observer: GithubThreadMergeObserver | undefined): void {
  observeThreadMerge = observer;
}

const MERGE_METHOD_RESULTS: Record<ThreadTodoMergeMethod, string> = {
  squash: "Squash-merged",
  rebase: "Rebased and merged",
  merge: "Merged",
};

function mergedResult(mergedUrl: string, params: GithubMergeOptions): ThreadPullRequestMergeResult {
  const verb = MERGE_METHOD_RESULTS[params.method];
  return {
    mergedUrl,
    summary: /^\d+$/.test(params.pullRequest)
      ? `${verb} #${params.pullRequest}`
      : verb,
  };
}

/**
 * GitHub refuses, for a token without `workflow`, any merge that changes
 * `.github/workflows/`. A retry fails the same way, so name the fix.
 */
export function mergeScopeHint(message: string): string {
  return /without [`'"]?workflow[`'"]? scope/i.test(message)
    ? ". Run `gh auth refresh -s workflow`, then retry."
    : "";
}

/**
 * gh appends the response body to a forge HTTP failure, so a gateway error
 * carries the proxy's whole HTML page. Returns the status of a 5xx, which is
 * GitHub's side and usually temporary, such as "502 Bad Gateway".
 */
export function ghServerErrorStatus(message: string): string | undefined {
  // Only the line's own status counts, never one quoted in its body.
  const match = /(?:status code:\s*|\bHTTP\s+)(\d{3})\b:?(?:\s+([A-Z][\w-]*(?: [A-Z][\w-]*)*))?/.exec(message);
  if (!match?.[1].startsWith("5")) return undefined;
  return match[2] ? `${match[1]} ${match[2]}` : match[1];
}

/**
 * Whether gh lost its connection rather than got an answer: Go words every
 * failed request as `Post "https://…": reason`, and gh a failed lookup as
 * "error connecting to". GitHub may already have acted on the request.
 */
export function isGhTransportFailure(line: string): boolean {
  return /\b(?:Get|Head|Post|Put|Patch|Delete) "https?:\/\/[^"\s]+": \S/.test(line) || /^error connecting to \S/i.test(line);
}

/** Drops an HTML response body gh appended to a failure line. */
export function withoutHtmlBody(message: string): string {
  return message.replace(/\s*body:\s*"\s*<[\s\S]*$/i, "");
}

/** The first line of a gh failure, without an HTML body, naming a 5xx as GitHub's. */
export function ghFailureLine(detail: string): string {
  const line = withoutHtmlBody(detail.split("\n")[0]);
  const serverError = ghServerErrorStatus(line);
  return serverError ? `GitHub returned ${serverError}, which is usually temporary` : line;
}

/**
 * What a failed gh run reports. A gh killed at its time limit has no stderr,
 * and its message starts with the whole command line, query and all.
 */
function ghErrorDetail(error: unknown): string {
  const err = error as { stderr?: string; message?: string; killed?: boolean };
  return err.stderr?.trim() || (err.killed ? "gh did not answer in time" : err.message || String(error));
}

/** How long the one state read after an unsettled merge may take. */
const UNSETTLED_MERGE_READ_MS = 15_000;

async function withinDeadline<T>(promise: Promise<T>, ms: number): Promise<T | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([promise, new Promise<undefined>((resolve) => { timer = setTimeout(() => resolve(undefined), ms); })]);
  } finally {
    clearTimeout(timer);
  }
}
const fetcherLog = getMainLogger("pwragent:pr-fetcher");

/** A provider failure in a read a merge waits on: the operator's first question is whether the merge went through. */
async function beforeMerge<T>(read: Promise<T>): Promise<T> {
  try {
    return await read;
  } catch (error) {
    if (!(error instanceof ForgeReadError) || error.code !== "provider_error") throw error;
    throw Object.assign(new ForgeReadError(error.code, `${error.message} Nothing was merged.`), { cause: error });
  }
}

/** Default re-probe cadence for `gh --version`. */
const DEFAULT_GH_AVAILABLE_CACHE_TTL_MS = 60_000;
/**
 * Default re-probe cadence for `gh auth status`. The auth-status call
 * spawns a subprocess and parses its output; the Applications settings
 * panel mounts every time the user opens that section (and twice in
 * development under React StrictMode). Without this cache each panel
 * open ran `gh auth status` twice. The cached value is still considered
 * fresh enough that switching between panels shows an instant pill
 * instead of a "Checking…" flash.
 *
 * Five minutes matches the ballpark of how often gh's session token
 * could change in practice (login, scope grant, sign-out). Users who
 * just changed their gh login can click "Re-check" — that bypasses
 * the cache via `invalidateGhCaches()`.
 */
const DEFAULT_GH_AUTH_STATUS_CACHE_TTL_MS = 5 * 60_000;

/**
 * How long a primed branch lookup stays usable. Short: it only has to survive
 * the gap between the batched fetch and the refresh it was fetched for, and a
 * stale primed value would be worse than a fresh subprocess.
 */
const DEFAULT_PRIMED_BRANCH_LOOKUP_TTL_MS = 30_000;

function primedBranchLookupKey(cwd: string, branch: string): string {
  return `${cwd}\0${branch}`;
}

function repositorySetKey(repos: GitHubRepoRef[]): string {
  return JSON.stringify([...new Set(repos.map(({ host, owner, repo }) => `${host}/${owner}/${repo}`.toLowerCase()))].sort());
}

/**
 * Parsed result of `gh auth status --hostname github.com`. Re-exports the
 * shared `GhStatus` type so tests and the IPC layer can refer to either name.
 */
/**
 * Merge the PRs a keyed GraphQL lookup returned for each repository, deduped
 * by URL. A missing entry means the provider could not answer (auth, retry
 * exhaustion or backoff); only an explicit [] confirms no PRs.
 */
function collectAnsweredPullRequests<R>(params: {
  refs: R[];
  answers: Map<string, PrSummary[]>;
  keyFor: (ref: R) => string;
  repos: Parameters<typeof prMatchesSourceRepository>[1];
  onProviderFailure?: () => void;
}): PrSummary[] {
  const byUrl = new Map<string, PrSummary>();
  for (const ref of params.refs) {
    const prs = params.answers.get(params.keyFor(ref));
    if (!prs) {
      params.onProviderFailure?.();
      continue;
    }
    for (const pr of prs) {
      if (prMatchesSourceRepository(pr, params.repos)) byUrl.set(pr.url, pr);
    }
  }
  return [...byUrl.values()];
}

export type GhAuthStatus = GhStatus;

// The owner selects the operator budget for merge-card stack checks. The
// standalone fetcher still supports gh-backed reads in tests.
let stackTransport: Pick<ForgeCiClient, "requestGithubForOperatorMergePreflight"> | undefined;

export function installGithubMergeStackTransport(transport: NonNullable<typeof stackTransport>): () => void {
  stackTransport = transport;
  return () => {
    if (stackTransport === transport) stackTransport = undefined;
  };
}

export type GithubPrFetcherOptions = {
  /** Share the app's in-process GraphQL client; tests inject a stub. */
  graphqlClient?: Pick<
    GithubGraphqlPrClient,
    "fetchPullRequests" | "fetchPullRequestsForBranches"
  > & Partial<Pick<GithubGraphqlPrClient, "fetchPullRequestsForCommits">>;
  /** Override configured-remote resolution — used by tests. */
  resolveGitHubRepos?: typeof resolveGitHubReposForDirectory;
  /** Override `gh --version` probe — used by tests. */
  probeGhAvailable?: () => Promise<boolean>;
  /** Override gh discovery — used by tests. */
  discoverGhCommands?: () => Promise<DesktopGhDiscoverySnapshot>;
  /** Override `gh auth status` runner — used by tests. */
  runGhAuthStatus?: () => Promise<{ stdout: string; stderr: string; ok: boolean }>;
  /**
   * How long the parsed `gh auth status` value stays fresh. Defaults
   * to `DEFAULT_GH_AUTH_STATUS_CACHE_TTL_MS` (5 min). Tests use a
   * smaller value (or zero) to verify cache eviction without timer
   * mocks.
   */
  authStatusCacheTtlMs?: number;
  /**
   * How long the `gh --version` availability probe stays fresh.
   * Defaults to `DEFAULT_GH_AVAILABLE_CACHE_TTL_MS` (60s).
   */
  ghAvailableCacheTtlMs?: number;
  /** Override the `gh` subprocess a to-do merge runs — used by tests. */
  runGhCommand?: (command: string, args: string[], options: { cwd?: string; timeout: number }) => Promise<{ stdout: string; stderr?: string }>;
};

export class GithubPrFetcher {
  private readonly graphqlClient: NonNullable<
    GithubPrFetcherOptions["graphqlClient"]
  >;
  private readonly resolveGitHubRepos: NonNullable<
    GithubPrFetcherOptions["resolveGitHubRepos"]
  >;
  private readonly probeGhAvailable: NonNullable<
    GithubPrFetcherOptions["probeGhAvailable"]
  > | undefined;
  private readonly discoverGhCommands: NonNullable<
    GithubPrFetcherOptions["discoverGhCommands"]
  >;
  private readonly runGhAuthStatus: NonNullable<
    GithubPrFetcherOptions["runGhAuthStatus"]
  >;
  private readonly authStatusCacheTtlMs: number;
  private readonly ghAvailableCacheTtlMs: number;
  private readonly runGhCommand: NonNullable<GithubPrFetcherOptions["runGhCommand"]>;
  private ghAvailableCache: { value: boolean; fetchedAt: number } | undefined;
  private ghDiscoveryCache:
    | { value: DesktopGhDiscoverySnapshot; fetchedAt: number }
    | undefined;
  private authStatusCache:
    | { value: GhAuthStatus; fetchedAt: number }
    | undefined;
  /**
   * Pending probe promise. While a real probe is in flight, parallel
   * callers (e.g. React StrictMode firing the Applications panel
   * mount twice in dev) share the same promise instead of each
   * starting their own subprocess. Cleared when the probe resolves.
   */
  private authStatusPending: Promise<GhAuthStatus> | undefined;
  /** Batched in-process branch lookups waiting to be consumed. See `primeBranchLookup`. */
  private readonly primedBranchLookups = new Map<
    string,
    { prs: PrSummary[]; reposKey: string; expiresAt: number }
  >();

  constructor(options: GithubPrFetcherOptions = {}) {
    this.graphqlClient =
      options.graphqlClient
      ?? new GithubGraphqlPrClient({
        getConfiguredGhCommand: () =>
          getDesktopSettingsService().resolveGhCommandPreference(),
      });
    this.resolveGitHubRepos =
      options.resolveGitHubRepos ?? resolveGitHubReposForDirectory;
    this.probeGhAvailable = options.probeGhAvailable;
    this.discoverGhCommands =
      options.discoverGhCommands
      ?? (options.probeGhAvailable
        ? async () => syntheticGhDiscovery(this.ghAvailableCache?.value ?? false)
        : async () =>
          await discoverGhCommands({
            configuredCommand:
              getDesktopSettingsService().resolveGhCommandPreference(),
            env: process.env,
          }));
    this.runGhAuthStatus =
      options.runGhAuthStatus
      ?? defaultRunGhAuthStatus(() => this.resolveGhCommand());
    this.authStatusCacheTtlMs =
      options.authStatusCacheTtlMs ?? DEFAULT_GH_AUTH_STATUS_CACHE_TTL_MS;
    this.ghAvailableCacheTtlMs =
      options.ghAvailableCacheTtlMs ?? DEFAULT_GH_AVAILABLE_CACHE_TTL_MS;
    this.runGhCommand = options.runGhCommand ?? (async (command, args, runOptions) => await execFileAsync(command, args, {
      ...(runOptions.cwd ? { cwd: runOptions.cwd } : {}),
      env: buildPwrAgentChildProcessEnv(process.env),
      timeout: runOptions.timeout,
      encoding: "utf8",
    }));
  }

  async markPullRequestReady(url: string): Promise<void> {
    await this.runGhCommand(await this.resolveGhCommand(), ["pr", "ready", url], { timeout: 30_000 });
  }

  /**
   * Merge one PR with the operator's gh, by `method`. Run only from an
   * explicit operator click (a thread to-do's confirmed merge). `pullRequest` is
   * a number, resolved against the repository at `cwd`, or a github.com URL.
   * The branch is left alone: `--delete-branch` would also check out the
   * default branch in `cwd`, which may be the thread's worktree.
   *
   * A base branch that requires a merge queue never takes a direct merge:
   * the PR is added to the queue (or auto-merge waits for its checks), the
   * method does not apply, and the summary says it was queued.
   */
  async mergePullRequest(params: GithubMergeOptions): Promise<ThreadPullRequestMergeResult> {
    const deadlineAt = params.deadlineAt;
    const signal = deadlineAt === undefined
      ? undefined
      : AbortSignal.timeout(Math.max(0, Math.min(2_147_483_647, deadlineAt - Date.now())));
    const assertWithinDeadline = () => {
      if (signal?.aborted || (deadlineAt !== undefined && Date.now() >= deadlineAt)) {
        throw new ForgeReadError("timed_out", "Merge request deadline expired.");
      }
    };
    assertWithinDeadline();
    const command = await this.resolveGhCommand();
    assertWithinDeadline();
    const run = async (args: string[], timeout = 30_000) => {
      // Covers direct merges, queue mutations, and native-stack merges even
      // when a prior read completed before the timer callback ran.
      assertWithinDeadline();
      return await this.runGhCommand(command, args, { ...(params.cwd ? { cwd: params.cwd } : {}), timeout });
    };
    let reference = parsePullRequestReferenceUrl(params.pullRequest);
    if (!reference) {
      const result = await run(["pr", "view", params.pullRequest, "--json", "url", "--jq", ".url"]);
      reference = parsePullRequestReferenceUrl(result.stdout.trim());
      if (!reference) throw new Error("Could not identify the pull request before merging.");
    }
    params.assertCanMerge?.(reference.url);
    const identified = reference;
    const merge = () => this.mergeIdentifiedPullRequest(identified, params, run, signal);
    try {
      return params.thread && observeThreadMerge ? await observeThreadMerge(params.thread, identified.url, merge) : await merge();
    } catch (error) {
      assertWithinDeadline();
      throw error;
    }
  }

  private async mergeIdentifiedPullRequest(
    reference: PullRequestReferenceIdentity,
    params: GithubMergeOptions,
    run: (args: string[], timeout?: number) => Promise<{ stdout: string; stderr?: string }>,
    signal?: AbortSignal,
  ): Promise<ThreadPullRequestMergeResult> {
    let checked: GithubStackMergeCheck | undefined;
    let mergeTarget = params.pullRequest;
    if (params.checkStackOrder || params.confirmedQueue) {
      try {
        checked = await this.checkStackOrder(reference, params, run, signal);
      } catch (error) {
        if (params.confirmedQueue || !(error instanceof ForgeReadError) || error.code !== "pull_request_redirected") throw error;
        const result = await run(["pr", "view", reference.url, "--json", "url", "--jq", ".url"]);
        const canonical = parsePullRequestReferenceUrl(result.stdout.trim());
        if (!canonical || canonical.kind !== "github" || canonical.provider !== reference.provider
          || canonical.number !== reference.number || (canonical.org === reference.org && canonical.repo === reference.repo)) throw error;
        params.assertCanMerge?.(canonical.url);
        reference = canonical;
        mergeTarget = canonical.url;
        checked = await this.checkStackOrder(reference, params, run, signal);
      }
    }
    const checkedBase = checked?.base;
    const checkedHead = checked?.headSha;
    const expectedHead = params.expectedHeadSha?.trim();
    if (expectedHead && checkedHead && checkedHead.toLowerCase() !== expectedHead.toLowerCase()) {
      throw new ForgeReadError(
        "head_changed",
        `Pull request #${reference.number} head moved from ${expectedHead.slice(0, 7)} to ${checkedHead.slice(0, 7)} before merge.`,
      );
    }
    const matchHead = expectedHead || checkedHead;
    const label = `#${reference.number}`;
    if (params.bypassChecks && (params.beforeConditionalMerge || params.confirmedQueue)) {
      throw new ForgeReadError("rejected", "Automated merges cannot bypass branch protection.");
    }
    if (params.confirmedQueue) {
      if (checked?.nativeStack) {
        throw new ForgeReadError("rejected", "Use the approved GitHub stack action after checking all affected layers.");
      }
      const { gate, beforeEnqueue } = await params.confirmedQueue.refresh(signal);
      if (!checked || checked.headSha !== gate.headSha) {
        throw new ForgeReadError("rejected", "The pull request head changed during the stack preflight.");
      }
      assertStackMergeBaseUnchanged(checked.base, gate.baseRef);
      const graphql = this.queueGraphql(reference, run, true);
      await runGithubQueueMerge(gate, (query, variables) => {
        params.assertCanMerge?.(reference.url);
        beforeEnqueue();
        return graphql(query, ["-f", `id=${variables.id}`, "-f", `head=${variables.head}`]);
      }, checked.headSha, { enqueueOnly: true });
      return { queued: true, summary: `GitHub admitted ${label} to the protected merge queue` };
    }
    // GitHub's own stacks merge only through its asynchronous merge, which
    // also takes a required merge queue.
    if (checked?.nativeStack) {
      if (params.bypassChecks) {
        throw new ForgeReadError("rejected", "Bypassing branch protection checks is not supported for GitHub stack merges.");
      }
      return await this.mergeAsynchronously(reference, params, run, matchHead, checked.nativeStack);
    }
    // Conditional admission must discover a required queue even before the first poll.
    // An explicit admin bypass skips queue enqueueing so `gh pr merge --admin` runs directly.
    const queueRepository = isMergeQueueRepository(reference.provider, reference.org, reference.repo);
    if (!params.bypassChecks && (queueRepository || params.beforeConditionalMerge)) {
      const queued = await this.mergeThroughQueue(reference, label, run, checkedBase, matchHead, params.beforeConditionalMerge);
      if (queued) return queued;
    }
    await recheckDetachedMergeBase(checked, reference.number, this.githubGet(reference, run, signal));
    if (params.beforeConditionalMerge) await params.beforeConditionalMerge(reference.url);
    let output: { stdout: string; stderr?: string };
    try {
      output = await run(["pr", "merge", mergeTarget, `--${params.method}`,
        ...(params.bypassChecks ? ["--admin"] : []),
        ...(matchHead ? ["--match-head-commit", matchHead] : []),
        ...(params.method !== "rebase" && params.commitTitle ? ["--subject", params.commitTitle] : []),
        ...(params.method !== "rebase" && params.commitMessage !== undefined ? ["--body", params.commitMessage] : []),
      ], 60_000);
    } catch (error) {
      const err = error as { stderr?: string; message?: string; killed?: boolean };
      const detail = err.stderr?.trim() || err.message || String(error);
      // A stack GitHub keeps, unseen by the order check (which a caller may
      // skip): still never land the layers below with this one.
      if (GITHUB_ASYNC_MERGE_REQUIRED.test(detail)) {
        if (params.bypassChecks) {
          throw new ForgeReadError("rejected", "Bypassing branch protection checks is not supported for GitHub stack merges.");
        }
        const get = this.githubGet(reference, run, signal);
        const pull = await get(`/pulls/${reference.number}`) as GithubStackPull;
        // The order check passed at one base; a stack GitHub formed since may have retargeted it.
        if (checkedBase !== undefined) assertStackMergeBaseUnchanged(checkedBase, pull?.base?.ref);
        if (matchHead && pull?.head?.sha && matchHead.toLowerCase() !== pull.head.sha.toLowerCase()) {
          throw new ForgeReadError("head_changed", "The pull request head changed while checking stack order. Read it again before merging.");
        }
        // Learned from the refusal: read the whole stack, so the decision and
        // the result account for every pull request in it.
        const stack = await assertGithubNativeStackMergeAllowed(reference.number, pull, get, undefined, {
          readLayers: true,
          repository: { provider: "github", host: reference.provider, owner: reference.org, repo: reference.repo },
          ...(params.mergeOpenLayersBelow ? { mergeOpenLayersBelow: params.mergeOpenLayersBelow } : {}),
        });
        return await this.mergeAsynchronously(reference, params, run, matchHead ?? pull?.head?.sha, stack);
      }
      // Refused for want of the queue: learn the repository and queue it.
      if (!params.bypassChecks && !queueRepository && mentionsMergeQueue(detail)) {
        noteMergeQueueRepository(reference.provider, reference.org, reference.repo);
        const queued = await this.mergeThroughQueue(reference, label, run, checkedBase, matchHead, params.beforeConditionalMerge);
        if (queued) return queued;
      }
      return await this.reportFailedMerge(reference, params, error, "gh pr merge failed", `gh pr merge did not finish ${label} within 60 seconds`);
    }
    // `gh pr merge` adds a PR to a required queue itself, and says so rather
    // than merging: report that, not a merge.
    const messages = `${output.stdout}\n${output.stderr ?? ""}`;
    const lines = messages.split("\n").map((line) => line.trimEnd());
    const alreadyQueued = lines.some((line) => line.endsWith(`${label} is already queued to merge`));
    if (alreadyQueued || mentionsMergeQueue(messages)) {
      noteMergeQueueRepository(reference.provider, reference.org, reference.repo);
      return { queued: true, summary: alreadyQueued
        ? `${label} is already in the merge queue`
        : `Sent ${label} to the merge queue: it merges once the queue's checks pass` };
    }
    if (lines.some((line) => line.endsWith(`${label} was already merged`))) {
      return { summary: `Pull request ${label} was already merged`, mergedUrl: reference.url, alreadyMerged: true };
    }
    return mergedResult(reference.url, params);
  }

  /**
   * Merge through GitHub's asynchronous merge with the operator's gh, waiting
   * up to a minute for GitHub to settle it.
   */
  private async mergeAsynchronously(
    reference: PullRequestReferenceIdentity,
    params: GithubMergeOptions,
    run: (args: string[], timeout?: number) => Promise<{ stdout: string; stderr?: string }>,
    sha: string | undefined,
    stack: GithubNativeStack | undefined,
  ): Promise<ThreadPullRequestMergeResult> {
    const label = `#${reference.number}`;
    const endpoint = `repos/${encodeURIComponent(reference.org)}/${encodeURIComponent(reference.repo)}`;
    let outcome: Awaited<ReturnType<typeof runGithubAsyncMerge>>;
    try {
      outcome = await runGithubAsyncMerge({
        number: reference.number, method: params.method, ...(sha ? { sha } : {}),
        request: async (method, route, body) => {
          if (method !== "GET" && params.beforeConditionalMerge) await params.beforeConditionalMerge(reference.url);
          const fields = Object.entries(body ?? {}).flatMap(([name, value]) => ["-f", `${name}=${value}`]);
          const response = await run(["api", "--hostname", reference.provider, "-X", method, endpoint + route, ...fields], 30_000);
          return JSON.parse(response.stdout);
        },
        isAlreadyRequested: (error) => /\(HTTP 409\)/.test(ghErrorDetail(error)),
      });
    } catch (error) {
      if (error instanceof ForgeReadError) throw new Error(error.message, { cause: error });
      return await this.reportFailedMerge(reference, params, error, "GitHub refused the merge", `GitHub did not answer the merge of ${label} within 30 seconds`);
    }
    if (outcome.status === "merged") {
      if (stack?.mergesWith?.length) {
        // GitHub landed the open layers below with it, bottom first.
        const landed = [...stack.mergesWith, reference.number].map((number) => `#${number}`);
        return {
          mergedUrl: reference.url,
          summary: `${MERGE_METHOD_RESULTS[params.method]} ${landed.length} PRs in a GitHub stack: ${landed.join(", ")}`
            + (githubStackLayersAboveNote(reference.number, stack) ? `. ${githubStackLayersAboveNote(reference.number, stack)}` : ""),
        };
      }
      const merged = mergedResult(reference.url, params);
      const above = githubStackLayersAboveNote(reference.number, stack);
      return above ? { ...merged, summary: `${merged.summary}. ${above}` } : merged;
    }
    if (outcome.status === "enqueued") {
      noteMergeQueueRepository(reference.provider, reference.org, reference.repo);
      return { queued: true, summary: `Sent ${label} to the merge queue: it merges once the queue's checks pass` };
    }
    return { queued: true, summary: outcome.alreadyRequested
      ? `GitHub is already merging ${label}`
      : `GitHub accepted the merge of ${label} and is still running it` };
  }

  /**
   * Report a merge gh could not finish. A gateway error or a killed gh can
   * follow a merge GitHub accepted, and the merge can land moments later:
   * read what happened before saying it failed.
   */
  private async reportFailedMerge(
    reference: PullRequestReferenceIdentity,
    params: GithubMergeOptions,
    error: unknown,
    failed: string,
    killed: string,
  ): Promise<ThreadPullRequestMergeResult> {
    const label = `#${reference.number}`;
    const err = error as { stderr?: string; message?: string; killed?: boolean };
    const detail = err.stderr?.trim() || err.message || String(error);
    const firstLine = withoutHtmlBody(detail.split("\n")[0]);
    const serverError = ghServerErrorStatus(firstLine);
    const unsettled = serverError
      ? `GitHub returned ${serverError} while merging ${label}`
      : err.killed ? killed
        : isGhTransportFailure(firstLine) ? `The connection to GitHub was lost while merging ${label}` : undefined;
    if (unsettled) {
      // One read through the client PR status polls with; no other route.
      const ref = parsePrRefFromUrl(reference.url);
      // The client retries with backoff, so bound the read: a degraded
      // GitHub must not hold the card after the merge already failed.
      const state = ref
        ? await withinDeadline(this.graphqlClient.fetchPullRequests([ref]), UNSETTLED_MERGE_READ_MS)
          .then((prs) => prs?.[0]?.lifecycleState, (readError: unknown) => {
            fetcherLog.warn("could not read a pull request's state after an unsettled merge", {
              pullRequest: reference.url, error: readError instanceof Error ? readError.message : String(readError),
            });
            return undefined;
          })
        : undefined;
      if (state === "merged") return mergedResult(reference.url, params);
      throw new Error(state
        ? `${unsettled}, and it had not merged when checked. Retry the merge: one that has since landed reports as already merged.`
        : `${unsettled}, and its state could not be checked. Retry the merge: one that went through reports as already merged.`, { cause: error });
    }
    throw new Error(`${failed}: ${firstLine}${mergeScopeHint(firstLine)}`, { cause: error });
  }

  /** A GitHub REST read for an operator's merge stack checks, through the owner transport when installed. */
  private githubGet(
    reference: PullRequestReferenceIdentity,
    run: (args: string[]) => Promise<{ stdout: string }>,
    signal?: AbortSignal,
    read?: ForgeCiClient["requestGithub"],
  ): (route: string) => Promise<unknown> {
    const endpoint = `repos/${encodeURIComponent(reference.org)}/${encodeURIComponent(reference.repo)}`;
    const repository = { provider: "github" as const, host: reference.provider, owner: reference.org, repo: reference.repo };
    const transport = stackTransport;
    return async (route) => {
      if (read) return await read(repository, { path: endpoint + route }, signal);
      if (transport) return await beforeMerge(transport.requestGithubForOperatorMergePreflight(repository, { path: endpoint + route }, signal));
      const response = await run(["api", "--hostname", reference.provider, endpoint + route]);
      return JSON.parse(response.stdout);
    };
  }

  private async checkStackOrder(
    reference: PullRequestReferenceIdentity,
    params: GithubMergeOptions,
    run: (args: string[]) => Promise<{ stdout: string }>,
    signal?: AbortSignal,
  ): Promise<GithubStackMergeCheck> {
    const cwd = params.cwd;
    const catalogs = cwd ? (await readStackClones([cwd], { signal }, "merge-preflight"))
      .flatMap(({ catalog }) => catalog.status === "ok" ? [catalog.catalog] : []) : [];
    const repository = { provider: "github" as const, host: reference.provider, owner: reference.org, repo: reference.repo };
    const transport = stackTransport;
    const stackRead = params.confirmedQueue?.stackRead;
    const githubGet = this.githubGet(reference, run, signal, stackRead);
    let remaining = 8;
    const assertBudget = () => {
      if (params.confirmedQueue && remaining-- <= 0) {
        throw new ForgeReadError("unavailable", "The protected queue stack preflight exceeded eight provider reads. Inspect the stack in GitHub.");
      }
    };
    return await checkGithubStackMerge(repository, reference.number, catalogs, async (route) => {
      assertBudget();
      return githubGet(route);
    }, async (query, variables) => {
      assertBudget();
      if (stackRead) {
        return (await stackRead(repository, { graphql: true, path: "", body: { query, variables } }, signal) as { data?: unknown }).data;
      }
      if (transport) {
        return (await beforeMerge(transport.requestGithubForOperatorMergePreflight(repository, {
          graphql: true, path: "", body: { query, variables },
        }, signal)) as { data?: unknown }).data;
      }
      try {
        const response = await run(["api", "graphql", "--hostname", reference.provider, "-f", `query=${query}`,
          "-f", `owner=${variables.owner}`, "-f", `repo=${variables.repo}`, "-F", `number=${variables.number}`]);
        const parsed = JSON.parse(response.stdout) as { data?: unknown; errors?: unknown[] };
        if (parsed.errors?.length) throw new Error("GitHub returned partial stack history.");
        return parsed.data;
      } catch (error) {
        throw new Error(ghFailureLine(ghErrorDetail(error)), { cause: error });
      }
    }, undefined, params.mergeOpenLayersBelow ? { mergeOpenLayersBelow: params.mergeOpenLayersBelow } : {});
  }

  /**
   * Add the PR to its base branch's merge queue when the branch requires
   * one. Undefined when it does not, or when the queue cannot be read, so
   * the caller merges with gh as before.
   */
  private async mergeThroughQueue(
    reference: PullRequestReferenceIdentity,
    label: string,
    run: (args: string[], timeout?: number) => Promise<{ stdout: string }>,
    checkedBase?: string,
    checkedHead?: string,
    beforeConditionalMerge?: GithubMergeOptions["beforeConditionalMerge"],
  ): Promise<{ summary: string; queued: true } | undefined> {
    const graphql = this.queueGraphql(reference, run, Boolean(beforeConditionalMerge));
    let gate;
    try {
      gate = parseGithubMergeQueueGate(await graphql(GITHUB_MERGE_QUEUE_GATE_QUERY, [
        "-f", `owner=${reference.org}`, "-f", `repo=${reference.repo}`, "-F", `number=${reference.number}`,
      ]), Boolean(beforeConditionalMerge));
    } catch (error) {
      if (beforeConditionalMerge) throw error;
      // A queue read that fails (an Enterprise Server without the queue
      // schema, a GraphQL outage) never blocks the merge: `gh pr merge` runs
      // as it always has, and it adds the PR to a queue itself when needed.
      fetcherLog.warn("could not read the merge queue before merging; merging with gh", {
        pullRequest: reference.url,
        error: error instanceof Error ? error.message : String(error),
      });
      return undefined;
    }
    if (checkedBase !== undefined) assertStackMergeBaseUnchanged(checkedBase, gate.baseRef);
    if (beforeConditionalMerge && gate.checks !== "SUCCESS") {
      throw new ForgeReadError("rejected", "The current commit is no longer green.");
    }
    if (beforeConditionalMerge && (!checkedHead || !gate.baseRef || gate.headSha !== checkedHead)) {
      throw new ForgeReadError("head_changed", "Cannot verify the merge queue for the selected revision.");
    }
    if (!gate.required) return undefined;
    if (checkedHead && gate.headSha && checkedHead !== gate.headSha) {
      throw new ForgeReadError("head_changed", "The pull request head changed while checking stack order. Read it again before merging.");
    }
    const result = await runGithubQueueMerge(gate, async (query, variables) => {
      if (beforeConditionalMerge) await beforeConditionalMerge(reference.url, true);
      return graphql(query, [
        "-f", `id=${variables.id}`, ...(variables.head ? ["-f", `head=${variables.head}`] : []),
      ]);
    }, checkedHead, beforeConditionalMerge ? { enqueueOnly: true } : undefined);
    if (result.action === "already_queued") {
      return { queued: true, summary: `${label} is already in the merge queue · ${describeMergeQueueState(result.status) ?? "queued"}` };
    }
    if (result.action === "auto_merge") {
      return { queued: true, summary: `Auto-merge on for ${label}: GitHub adds it to the merge queue when its checks pass` };
    }
    return {
      queued: true,
      summary: `Added ${label} to the merge queue · ${describeMergeQueueState(result.status) ?? "queued"}`,
    };
  }

  private queueGraphql(
    reference: PullRequestReferenceIdentity, run: (args: string[]) => Promise<{ stdout: string }>, strict = false,
  ) {
    const host = ["--hostname", reference.provider];
    return async (query: string, fields: string[]) => {
      try {
        const result = await run(["api", "graphql", ...host, "-f", `query=${query}`, ...fields]);
        const parsed = JSON.parse(result.stdout) as { data?: unknown; errors?: unknown[] };
        if (strict && parsed.errors?.length) throw new Error("GitHub returned a GraphQL error.");
        return parsed.data;
      } catch (error) {
        const detail = ghFailureLine(ghErrorDetail(error));
        throw new Error(`gh api graphql failed: ${detail}${mergeScopeHint(detail)}`, { cause: error });
      }
    };
  }

  async isGhAvailable(): Promise<boolean> {
    if (
      this.ghAvailableCache
      && Date.now() - this.ghAvailableCache.fetchedAt < this.ghAvailableCacheTtlMs
    ) {
      return this.ghAvailableCache.value;
    }
    const value = this.probeGhAvailable
      ? await this.probeGhAvailable()
      : Boolean((await this.readGhDiscovery()).selectedCommand);
    this.ghAvailableCache = { value, fetchedAt: Date.now() };
    return value;
  }

  /**
   * Fetch all open PRs for the given branches in one in-process GraphQL call.
   * Caller batches by cwd; fork and upstream remotes share the same request.
   *
   * Why open-only: merged/closed PRs are terminal lifecycle states. Once we've
   * stored a terminal lifecycle on the overlay, we never re-fetch through this
   * open-only path — it only needs to surface non-terminal PRs we might want
   * to refresh.
   *
   * GraphQL answers by branch, then this compatibility method filters terminal
   * lifecycle states and deduplicates any repeated PR URLs.
   */
  async fetchOpenPullRequests(params: {
    cwd: string;
    branches: string[];
  }): Promise<PrSummary[]> {
    if (params.branches.length === 0) {
      return [];
    }
    const repos = await this.resolveGitHubRepos(params.cwd);
    if (repos.length === 0 || !(await this.isGhAvailable())) {
      return [];
    }

    try {
      const refs = repos.flatMap((repo) =>
        params.branches.map((branch) => ({
          ...(repo.host !== "github.com" ? { host: repo.host } : {}),
          owner: repo.owner,
          repo: repo.repo,
          branch,
        })),
      );
      const byBranch = await this.graphqlClient.fetchPullRequestsForBranches(refs);
      const byUrl = new Map<string, PrSummary>();
      for (const ref of refs) {
        for (const pr of byBranch.get(branchRefKey(ref)) ?? []) {
          if (pr.lifecycleState === "open" && prMatchesSourceRepository(pr, repos)) {
            byUrl.set(pr.url, pr);
          }
        }
      }
      return [...byUrl.values()];
    } catch (error) {
      fetcherLog.debug("in-process open PR lookup failed", {
        cwd: params.cwd,
        branchCount: params.branches.length,
        error: error instanceof Error ? error.message : String(error),
      });
      return [];
    }
  }

  /**
   * Fetch the latest state for a single branch, including merged/closed PRs.
   * This is the renderer's authoritative on-selection/user-refresh path, now
   * using the same in-process GraphQL transport as background discovery.
   */
  async fetchAllPullRequestsForBranch(params: {
    cwd: string;
    branch: string;
    /**
     * Discovery may have primed this branch with a short-lived GraphQL result.
     * User/post-turn refreshes set this false because they promise an
     * authoritative read. The primed value is discarded so it cannot race the
     * fresh result into a later scheduled refresh.
     */
    allowPrimed?: boolean;
    onProviderFailure?: () => void;
  }): Promise<PrSummary[]> {
    // A batched in-process lookup may already have answered this exact
    // (cwd, branch). Consuming it here is what lets the background discovery
    // sweep avoid one `gh` subprocess per branch without changing any of the
    // PR→thread attachment logic below this call.
    const primed = this.takePrimedBranchLookup(params.cwd, params.branch);
    const repos = await this.resolveGitHubRepos(params.cwd);
    if (repos.length === 0) return [];
    // A batch may have observed a different set than this checkout's live
    // lookup. Filtering such an answer cannot establish completeness.
    if (params.allowPrimed !== false && primed?.reposKey === repositorySetKey(repos)) {
      return primed.prs.filter((pr) => prMatchesSourceRepository(pr, repos));
    }
    if (!(await this.isGhAvailable())) {
      params.onProviderFailure?.();
      return [];
    }
    try {
      const refs = repos.map((repo) => ({
        ...(repo.host !== "github.com" ? { host: repo.host } : {}),
        owner: repo.owner,
        repo: repo.repo,
        branch: params.branch,
      }));
      return collectAnsweredPullRequests({
        refs,
        answers: await this.graphqlClient.fetchPullRequestsForBranches(refs),
        keyFor: branchRefKey,
        repos,
        onProviderFailure: params.onProviderFailure,
      });
    } catch (error) {
      params.onProviderFailure?.();
      fetcherLog.debug("in-process branch PR lookup failed", {
        cwd: params.cwd,
        branch: params.branch,
        error: error instanceof Error ? error.message : String(error),
      });
      return [];
    }
  }

  /**
   * Fetch the PRs GitHub associates with one commit, in every configured
   * repository. Callers decide which of them belong to the branch; this only
   * reports what GitHub answered. Never primed: discovery batches branches.
   */
  async fetchPullRequestsForCommit(params: {
    cwd: string;
    sha: string;
    onProviderFailure?: () => void;
  }): Promise<PrSummary[]> {
    const fetchForCommits = this.graphqlClient.fetchPullRequestsForCommits?.bind(this.graphqlClient);
    const sha = params.sha.trim().toLowerCase();
    if (!fetchForCommits || !/^[0-9a-f]{40}$/.test(sha)) return [];
    const repos = await this.resolveGitHubRepos(params.cwd);
    if (repos.length === 0) return [];
    if (!(await this.isGhAvailable())) {
      params.onProviderFailure?.();
      return [];
    }
    try {
      const refs = repos.map((repo) => ({
        ...(repo.host !== "github.com" ? { host: repo.host } : {}),
        owner: repo.owner,
        repo: repo.repo,
        sha,
      }));
      return collectAnsweredPullRequests({
        refs,
        answers: await fetchForCommits(refs),
        keyFor: commitRefKey,
        repos,
        onProviderFailure: params.onProviderFailure,
      });
    } catch (error) {
      params.onProviderFailure?.();
      fetcherLog.debug("in-process commit PR lookup failed", {
        cwd: params.cwd,
        sha,
        error: error instanceof Error ? error.message : String(error),
      });
      return [];
    }
  }

  /**
   * Fetch the latest state for a retained PR chip by URL through the
   * in-process by-number GraphQL query. The URL identifies the base repository,
   * so this does not depend on the linked directory still existing.
   */
  async fetchPullRequestByUrl(params: {
    cwd: string;
    url: string;
    /**
     * Called only when the provider could not answer. `undefined` alone
     * cannot carry that: it is also how a PR that no longer exists, and a
     * URL this provider does not own, come back. Callers that suppress
     * caching on a partial lookup must key on this, not on the result.
     */
    onProviderFailure?: () => void;
  }): Promise<PrSummary | undefined> {
    return (await this.fetchPullRequestsByUrls([params.url], params.onProviderFailure))[0];
  }

  /** One by-number lookup for related PRs. Results can be partial or out of order. */
  async fetchPullRequestsByUrls(urls: readonly string[], onProviderFailure?: () => void): Promise<PrSummary[]> {
    if (!(await this.isGhAvailable())) {
      onProviderFailure?.();
      return [];
    }
    const refs = [];
    for (const url of urls) {
      const ref = parsePrRefFromUrl(url);
      if (!ref || !getForgeHostRegistry().isHostEnabled("github", ref.host ?? "github.com")) return [];
      refs.push(ref);
    }
    try {
      return await this.graphqlClient.fetchPullRequests(refs);
    } catch (error) {
      onProviderFailure?.();
      fetcherLog.debug("in-process retained PR lookup failed", {
        count: urls.length,
        error: error instanceof Error ? error.message : String(error),
      });
      return [];
    }
  }

  /**
   * Probe `gh auth status` and return parsed installed / logged-in /
   * scopes info for the Applications settings panel. Result is cached
   * for `authStatusCacheTtlMs` (default 5 min) so reopening the
   * Applications pane (or React StrictMode's intentional double-mount
   * in dev) does not re-spawn the subprocess. Use `invalidateGhCaches()`
   * (which the Re-check button drives via `recheck: true`) to force a
   * fresh probe.
   *
   * Concurrent callers share the same in-flight promise — without
   * this, the StrictMode dev double-mount issued two parallel IPC
   * calls that BOTH missed the resolved-value cache (which is only
   * populated after the subprocess returns) and both spawned
   * `gh auth status`. The promise-level dedup ensures the second
   * caller waits on the first instead.
   *
   * The fetcher logs at debug level on each fresh probe (cached
   * returns + in-flight sharers stay silent) — keeps the log signal
   * one-line-per-real-fetch instead of N-lines-per-mount.
   */
  async getAuthStatus(): Promise<GhAuthStatus> {
    if (
      this.authStatusCache
      && Date.now() - this.authStatusCache.fetchedAt < this.authStatusCacheTtlMs
    ) {
      return this.authStatusCache.value;
    }

    if (this.authStatusPending) {
      return await this.authStatusPending;
    }

    const pending = (async (): Promise<GhAuthStatus> => {
      let value: GhAuthStatus;
      if (!(await this.isGhAvailable())) {
        const discovery = await this.readGhDiscovery();
        value = {
          installed: false,
          discovery,
          loggedIn: false,
          scopes: [],
          hasRepoScope: false,
          reason: "gh CLI is not installed",
        };
      } else {
        const discovery = await this.readGhDiscovery();
        const result = await this.runGhAuthStatus();
        value = withGhDiscovery(parseGhAuthStatus(result), discovery);
      }
      this.authStatusCache = { value, fetchedAt: Date.now() };
      fetcherLog.debug("gh auth status", {
        installed: value.installed,
        loggedIn: value.loggedIn,
        hasRepoScope: value.hasRepoScope,
        scopeCount: value.scopes.length,
      });
      return value;
    })();

    this.authStatusPending = pending;
    try {
      return await pending;
    } finally {
      // Only the original initiator clears the pending slot. By the
      // time we reach this finally, all in-flight sharers have
      // already resolved against the same promise — clearing here
      // doesn't race them.
      if (this.authStatusPending === pending) {
        this.authStatusPending = undefined;
      }
    }
  }

  /**
   * Seed results for specific (cwd, branch) lookups so the next
   * `fetchAllPullRequestsForBranch` for each one answers from memory instead of
   * spawning `gh`.
   *
   * Entries are **single-use** and short-lived on purpose: a primed value is
   * consumed by the one refresh it was fetched for, so a later user-triggered
   * refresh gets its own in-process read rather than silently reusing someone
   * else's fetch. Only prime branches GitHub actually answered for — priming
   * `[]` for a failed lookup would record a false "no PRs".
   */
  primeBranchLookup(
    entries: { cwd: string; branch: string; repos: GitHubRepoRef[]; prs: PrSummary[] }[],
    ttlMs = DEFAULT_PRIMED_BRANCH_LOOKUP_TTL_MS,
  ): void {
    const expiresAt = Date.now() + ttlMs;
    for (const entry of entries) {
      this.primedBranchLookups.set(primedBranchLookupKey(entry.cwd, entry.branch), {
        prs: entry.prs,
        reposKey: repositorySetKey(entry.repos),
        expiresAt,
      });
    }
  }

  private takePrimedBranchLookup(
    cwd: string,
    branch: string,
  ) {
    const key = primedBranchLookupKey(cwd, branch);
    const entry = this.primedBranchLookups.get(key);
    if (!entry) {
      return undefined;
    }
    this.primedBranchLookups.delete(key);
    if (Date.now() > entry.expiresAt) {
      return undefined;
    }
    return entry;
  }

  /** Force the next `isGhAvailable` call to re-probe — used by Re-check. */
  invalidateGhAvailable(): void {
    this.ghAvailableCache = undefined;
    this.ghDiscoveryCache = undefined;
  }

  /**
   * Clear both the gh-availability cache AND the parsed-auth-status
   * cache (resolved value + any in-flight pending promise). The IPC
   * handler for `getGhStatus({ recheck: true })` routes here so the
   * Re-check button starts from a clean slate.
   */
  invalidateGhCaches(): void {
    this.ghAvailableCache = undefined;
    this.ghDiscoveryCache = undefined;
    this.authStatusCache = undefined;
    this.authStatusPending = undefined;
  }

  private async readGhDiscovery(): Promise<DesktopGhDiscoverySnapshot> {
    if (
      this.ghDiscoveryCache
      && Date.now() - this.ghDiscoveryCache.fetchedAt < this.ghAvailableCacheTtlMs
    ) {
      return this.ghDiscoveryCache.value;
    }

    const value = await this.discoverGhCommands();
    this.ghDiscoveryCache = { value, fetchedAt: Date.now() };
    return value;
  }

  private async resolveGhCommand(): Promise<string> {
    const command = (await this.readGhDiscovery()).selectedCommand;
    if (!command) {
      throw new Error("gh CLI is not installed");
    }
    return command;
  }
}

/**
 * Parse `gh auth status --hostname github.com` text. Pinned against gh 2.88.1
 * output. Sample (Logged in):
 *
 *     github.com
 *       ✓ Logged in to github.com account huntharo (keyring)
 *       - Active account: true
 *       - Git operations protocol: ssh
 *       - Token: gho_************************************
 *       - Token scopes: 'repo', 'read:org', 'workflow'
 *
 * Sample (Not logged in): "You are not logged into any GitHub hosts."
 */
export function parseGhAuthStatus(input: {
  stdout: string;
  stderr: string;
  ok: boolean;
}): GhAuthStatus {
  // gh writes the human-readable status to stderr; older versions used
  // stdout. Handle both.
  const text = `${input.stdout}\n${input.stderr}`;
  const accountMatch = text.match(
    /Logged in to github\.com account ([^\s]+)/i,
  )
    ?? text.match(/Logged in to github\.com as ([^\s]+)/i);
  const scopesMatch = text.match(/Token scopes:\s*(.+)/i);
  const scopes = scopesMatch
    ? scopesMatch[1]!
        .split(",")
        .map((scope) => scope.trim().replace(/^['"]|['"]$/g, ""))
        .filter(Boolean)
    : [];
  const hasRepoScope = scopes.includes("repo") || scopes.includes("public_repo");
  const loggedIn = input.ok && (Boolean(accountMatch) || /Logged in to github\.com/i.test(text));

  return {
    installed: true,
    loggedIn,
    account: accountMatch?.[1],
    scopes,
    hasRepoScope,
    permissionState: !loggedIn ? "unknown"
      : scopes.includes("repo") ? "sufficient"
      : scopes.includes("public_repo") ? "limited"
      : scopes.length === 0 ? "unknown" : "insufficient",
    reason: loggedIn
      ? scopes.includes("repo")
        // A resting success state explains nothing. The caveats that used to
        // be spelled out here — org SSO, per-repository access — surface as a
        // real failure on the PR that hits them, where they are actionable.
        ? undefined
        : scopes.includes("public_repo")
          ? "Public repositories only. Private repositories require the repo scope."
          : scopes.length === 0
            ? "Token scopes are not reported. Fine-grained tokens need repository access with Pull requests, Checks, and Commit statuses read permissions."
            : "Token is missing the `repo` scope. Run `gh auth refresh -s repo` to grant it."
      // No reason line: the pill says "Not signed in" and the pane's sign-in
      // field carries the command, so a third restatement adds nothing.
      : undefined,
  };
}

function defaultRunGhAuthStatus(
  resolveGhCommand: () => Promise<string>,
): NonNullable<GithubPrFetcherOptions["runGhAuthStatus"]> {
  return async () => {
    try {
      const command = await resolveGhCommand();
      const result = await execFileAsync(
        command,
        ["auth", "status", "--hostname", "github.com"],
        {
          env: buildPwrAgentChildProcessEnv(process.env),
          timeout: 5_000,
          encoding: "utf8",
        },
      );
      return { stdout: result.stdout, stderr: result.stderr, ok: true };
    } catch (error) {
      // gh exits non-zero when not logged in; capture its stderr/stdout for parsing.
      const err = error as { stdout?: string; stderr?: string };
      return {
        stdout: err.stdout ?? "",
        stderr: err.stderr ?? (error instanceof Error ? error.message : ""),
        ok: false,
      };
    }
  };
}

function withGhDiscovery(
  status: GhAuthStatus,
  discovery: DesktopGhDiscoverySnapshot,
): GhAuthStatus {
  const selected = discovery.candidates.find((candidate) => candidate.selected);
  return {
    ...status,
    command: selected?.command ?? discovery.selectedCommand,
    version: selected?.version,
    discovery,
  };
}

function syntheticGhDiscovery(available: boolean): DesktopGhDiscoverySnapshot {
  if (!available) {
    return { candidates: [] };
  }

  return {
    selectedCommand: "gh",
    selectedSource: "path",
    candidates: [
      {
        command: "gh",
        source: "path",
        executable: true,
        selected: true,
      },
    ],
  };
}
