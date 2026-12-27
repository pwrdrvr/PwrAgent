import type {
  ThreadDependencyCondition,
  ThreadDependencyEvidence,
  ThreadDependencyMergeBuildObservation,
} from "@pwragent/shared/contracts/thread-dependencies";
import {
  THREAD_DEPENDENCY_MERGE_BUILD_MAX_FOLLOWS,
  THREAD_DEPENDENCY_MERGE_BUILD_WAITING_REASON,
} from "@pwragent/shared/contracts/thread-dependencies";
import type { ForgeRepository } from "../pr-status/forge-tool-contract";
import { repositoryUrl } from "../pr-status/forge-tool-contract";

/**
 * Continue After a merge build. When a watched PR merges, the owner finds the
 * commit the merge put on the target branch and checks what reported on it,
 * from the main process: no model, no thread, and no SQLite write per check.
 * The wait ends when every check on that commit has finished.
 */

// One snapshot per successful GET. Derived indexes share its exact lifetime.
type MergeBuildSnapshot = { completed: number; workflows?: GithubWorkflowIndex };
type MergeBuildResponse = { value: unknown; snapshot: MergeBuildSnapshot };

/** Optional cache controls for merge-build REST GETs. */
export type MergeBuildGetOptions = {
  /** Bypass any TTL-cached entry and fetch a fresh response from the forge. */
  bypassCache?: boolean;
  /** Invoked when a read was served from a cached entry rather than a fresh forge request. */
  onCacheHit?: () => void;
  /** Only join requests dispatched after the prerequisite snapshot completed. */
  after?: number;
  onSnapshot?: (snapshot: MergeBuildSnapshot) => void;
  /** Deadline for optional workflow metadata. */
  signal?: AbortSignal;
};

/** One admitted forge REST GET, relative to the API root. */
export type MergeBuildGet = (repository: ForgeRepository, path: string, options?: MergeBuildGetOptions) => Promise<unknown>;

export type MergeBuildTarget = {
  repository: ForgeRepository;
  mergeCommitSha: string;
  baseBranch?: string;
  /** Epoch milliseconds. */
  mergedAt?: number;
};

/** The evidence reason while a merged PR's build runs. Constant, so checks write nothing. */
export const MERGE_BUILD_WAITING_REASON = THREAD_DEPENDENCY_MERGE_BUILD_WAITING_REASON;
/** Before the merge, the same wait reads as a PR wait. */
export const MERGE_BUILD_WAITING_FOR_MERGE_REASON = "Waiting for PR merge";
/**
 * A finished build is believed only this long after the merge: a slow
 * workflow can register its first check after a fast one has finished.
 */
export const MERGE_BUILD_SETTLE_MS = 60_000;
/** Nothing reporting on the merge commit this long after the merge ends the wait. */
export const MERGE_BUILD_NO_CHECKS_MS = 20 * 60_000;
/** Consecutive checks that could not find the merge commit, or its PR. */
export const MERGE_BUILD_GONE_CHECKS = 3;
/** Any failure that lasts this long ends the wait, so no wait polls forever. */
export const MERGE_BUILD_UNREADABLE_MS = 24 * 60 * 60_000;
/** Post-merge builds cannot decide within the first minute, so poll every 60 s for ten minutes, then every 2 min. */
export const MERGE_BUILD_POLL_FAST_MS = 60_000;
export const MERGE_BUILD_POLL_SLOW_MS = 120_000;
export const MERGE_BUILD_READ_CACHE_TTL_MS = 55_000;
const MERGE_BUILD_READ_CACHE_MAX_ENTRIES = 256;

export function mergeBuildPollDelay(firstCheckedAt: number, now: number): number {
  return now - firstCheckedAt < 10 * 60_000 ? MERGE_BUILD_POLL_FAST_MS : MERGE_BUILD_POLL_SLOW_MS;
}

const IMMUTABLE_GITHUB_COMPARE_PATTERN = /\/compare\/[0-9a-f]{40}(?:[0-9a-f]{24})?\.\.\.[0-9a-f]{40}(?:[0-9a-f]{24})?(?:\?|$)/i;
const IMMUTABLE_GITLAB_MERGE_BASE_PATTERN = /\/repository\/merge_base\?refs%5B%5D=[0-9a-f]{40}(?:[0-9a-f]{24})?&refs%5B%5D=[0-9a-f]{40}(?:[0-9a-f]{24})?$/i;

function isImmutableAncestryPath(path: string): boolean {
  return IMMUTABLE_GITHUB_COMPARE_PATTERN.test(path) || IMMUTABLE_GITLAB_MERGE_BASE_PATTERN.test(path);
}

/**
 * Coalesces duplicate merge-build reads across concurrent or back-to-back
 * merged PRs watching the same `(repository, sha)` or branch head. Mutable
 * reads stay cached just under one poll interval so a single watch still
 * refreshes every tick, and immediately expire if the wall clock jumps
 * backward; SHA-to-SHA ancestry checks are immutable. Callers that would act
 * terminally on a cached branch head re-read with `bypassCache: true`.
 * Rejected reads are never cached.
 */
export class MergeBuildReadCache {
  private readonly entries = new Map<string, MergeBuildResponse & { storedAt: number; expiresAt: number; seq: number }>();
  private readonly inFlight = new Map<string, { seq: number; response: Promise<MergeBuildResponse> }>();
  private generation = 0;
  private sequence = 0;
  private readonly ttlMs: number;
  private readonly maxEntries: number;
  private readonly now: () => number;

  constructor(options: { ttlMs?: number; maxEntries?: number; now?: () => number } = {}) {
    this.ttlMs = options.ttlMs ?? MERGE_BUILD_READ_CACHE_TTL_MS;
    this.maxEntries = options.maxEntries ?? MERGE_BUILD_READ_CACHE_MAX_ENTRIES;
    this.now = options.now ?? (() => Date.now());
  }

  wrap(get: MergeBuildGet): MergeBuildGet {
    return (repository, path, options) => this.read(repository, path, get, options);
  }

  async read(repository: ForgeRepository, path: string, get: MergeBuildGet, options?: MergeBuildGetOptions): Promise<unknown> {
    const { value, snapshot } = await this.response(repository, path, get, options);
    options?.onSnapshot?.(snapshot);
    return value;
  }

  private response(repository: ForgeRepository, path: string, get: MergeBuildGet, options?: MergeBuildGetOptions): Promise<MergeBuildResponse> {
    const after = options?.after ?? 0;
    const key = `${repository.provider}:${repository.host.toLowerCase()}/${repository.owner.toLowerCase()}/${repository.repo.toLowerCase()}:${path}`;
    const bypass = options?.bypassCache === true;
    const now = this.now();
    if (!bypass) {
      const cached = this.entries.get(key);
      if (cached) {
        const fresh = cached.expiresAt === Number.POSITIVE_INFINITY
          || (cached.storedAt <= now && cached.expiresAt > now);
        if (fresh && cached.seq > after) {
          this.entries.delete(key);
          this.entries.set(key, cached);
          options?.onCacheHit?.();
          return Promise.resolve(cached);
        }
        this.entries.delete(key);
      }
      const existing = this.inFlight.get(key);
      if (existing && existing.seq > after) return existing.response;
    } else {
      this.entries.delete(key);
    }
    const generation = this.generation;
    const seq = ++this.sequence;
    const immutable = isImmutableAncestryPath(path);
    const fetch = () => options?.signal ? get(repository, path, { signal: options.signal }) : get(repository, path);
    const pending: Promise<MergeBuildResponse> = Promise.resolve().then(fetch).then((value) => {
      if (this.inFlight.get(key)?.response === pending) this.inFlight.delete(key);
      const snapshot = { completed: ++this.sequence };
      if (generation === this.generation) {
        const current = this.entries.get(key);
        if (!current || current.seq <= seq) {
          const storedAt = this.now();
          this.entries.delete(key);
          this.entries.set(key, {
            value, snapshot,
            storedAt,
            expiresAt: immutable ? Number.POSITIVE_INFINITY : storedAt + this.ttlMs,
            seq,
          });
          while (this.entries.size > this.maxEntries) {
            const oldest = this.entries.keys().next().value;
            if (oldest === undefined) break;
            this.entries.delete(oldest);
          }
        }
      }
      return { value, snapshot };
    }, (error) => {
      if (this.inFlight.get(key)?.response === pending) this.inFlight.delete(key);
      throw error;
    });
    if (!bypass || !this.inFlight.has(key)) {
      this.inFlight.set(key, { seq, response: pending });
    }
    return pending;
  }

  clear(): void {
    this.generation += 1;
    this.entries.clear();
    this.inFlight.clear();
  }
}

/** Checks run at most 2 min apart; a longer gap starts a new failure streak. */
const STREAK_GAP_MS = 15 * 60_000;
/** Up to 300 check runs on one commit. */
const MAX_CHECK_PAGES = 3;
const MAX_FAILED_CHECKS = 12;

const FAILED = new Set(["failure", "timed_out", "startup_failure", "action_required", "error", "failed"]);
const CANCELLED = new Set(["cancelled", "canceled", "stale"]);
const SKIPPED = new Set(["skipped"]);
const PASSED = new Set(["success", "neutral"]);

function optionalRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function record(value: unknown): Record<string, unknown> {
  const row = optionalRecord(value);
  if (!row) throw new Error("The forge returned an invalid object.");
  return row;
}

function list(value: unknown): Record<string, unknown>[] {
  if (!Array.isArray(value)) throw new Error("The forge returned an invalid list.");
  return value.map(record);
}

/** Provider text is data: one line, no control characters, bounded. */
function label(value: unknown, max = 120): string | undefined {
  if (typeof value !== "string") return undefined;
  const clean = value.replace(/[\u0000-\u001f\u007f]+/g, " ").trim();
  return clean ? clean.slice(0, max) : undefined;
}

/** A provider link on the repository's own host, else the commit page. */
function link(value: unknown, fallback: string): string {
  try {
    const url = new URL(String(value));
    if (url.protocol === "https:" && !url.username && !url.password && url.host === new URL(fallback).host) return `${url.origin}${url.pathname}`;
  } catch { /* Use the commit page. */ }
  return fallback;
}

/**
 * The merge commit a merged PR's terminal details name. A lookup that failed
 * is not cached and is asked again at the next check, so it is an ordinary
 * read failure. Only a forge answer without a merge commit is `not_found`,
 * which ends the wait after a few checks.
 */
export function mergeCommitOf(details: { mergeCommitSha?: string; detailsUnavailableReason?: string } | undefined): string {
  if (details?.mergeCommitSha) return details.mergeCommitSha;
  if (details?.detailsUnavailableReason) throw new Error(details.detailsUnavailableReason);
  throw Object.assign(new Error("The forge has not reported the merge commit."), { code: "not_found" });
}

type FailedCheck = NonNullable<ThreadDependencyMergeBuildObservation["failedChecks"]>[number];
type WorkflowRun = NonNullable<FailedCheck["workflowRun"]>;
type Check = FailedCheck & { state: "passed" | "failed" | "cancelled" | "skipped" | "running" | "queued" };

/**
 * Every check on the merge commit, in the one vocabulary
 * `evaluateMergeBuildCondition` reads.
 *
 * A build that a newer push to the branch cancelled says nothing about the
 * merge. Its build then continues on the branch head, when that head
 * contains the merge commit: the head's build runs this PR's change with
 * whatever came after it. `previous` carries the commit followed so far, so
 * later checks read it directly. At most
 * `THREAD_DEPENDENCY_MERGE_BUILD_MAX_FOLLOWS` builds are followed; a build
 * cancelled after that, or with no newer head that contains the merge,
 * reports `cancelled`, which counts as a pass.
 */
export async function readMergeBuild(get: MergeBuildGet, target: MergeBuildTarget, now: number,
  previous?: ThreadDependencyMergeBuildObservation): Promise<ThreadDependencyMergeBuildObservation> {
  const carried = previous?.followedSha && previous.mergeCommitSha === target.mergeCommitSha ? previous : undefined;
  let follow = carried?.followedSha
    ? { sha: carried.followedSha, at: carried.followedAt ?? now, count: carried.follows ?? 1 }
    : undefined;
  for (;;) {
    const sha = follow?.sha ?? target.mergeCommitSha;
    const startedAt = follow?.at ?? target.mergedAt
      ?? (previous?.mergeCommitSha === sha ? previous.mergedAt : undefined);
    const checks = target.repository.provider === "gitlab" ? await readGitlabPipelines(get, target, sha)
      : await readGithubChecks(get, target, sha, startedAt !== undefined && now - startedAt >= MERGE_BUILD_SETTLE_MS);
    const observation = observe(target, checks, now, follow);
    if (observation.conclusion !== "cancelled" || (follow?.count ?? 0) >= THREAD_DEPENDENCY_MERGE_BUILD_MAX_FOLLOWS || !target.baseBranch) {
      return observation;
    }
    const head = await readNewerBranchHead(get, target, sha).catch((error: unknown) => {
      // A branch or commit the forge no longer has, such as a stacked PR's
      // deleted base branch, has no newer build: the cancelled build stands,
      // as it did before builds were followed. Any other error is retried.
      if (isGoneForgeError(error)) return undefined;
      throw error;
    });
    if (!head) return observation;
    follow = { sha: head, at: now, count: (follow?.count ?? 0) + 1 };
  }
}

async function readBranchHeadForMerge(
  get: MergeBuildGet,
  target: MergeBuildTarget,
  sha: string,
  options?: MergeBuildGetOptions,
): Promise<string | undefined> {
  const { repository, mergeCommitSha, baseBranch } = target;
  if (!baseBranch) return undefined;
  if (repository.provider === "gitlab") {
    const project = `projects/${encodeURIComponent(`${repository.owner}/${repository.repo}`)}`;
    const branch = record(await get(repository, `${project}/repository/branches/${encodeURIComponent(baseBranch)}`, options));
    const head = commitId(record(branch.commit ?? {}).id);
    if (!head || head === sha) return undefined;
    const query = new URLSearchParams();
    query.append("refs[]", mergeCommitSha);
    query.append("refs[]", head);
    // The merge commit is in the head when it is their merge base.
    const base = record(await get(repository, `${project}/repository/merge_base?${query}`));
    return commitId(base.id) === mergeCommitSha ? head : undefined;
  }
  const repo = `repos/${encodeURIComponent(repository.owner)}/${encodeURIComponent(repository.repo)}`;
  const branch = record(await get(repository, `${repo}/branches/${encodeURIComponent(baseBranch)}`, options));
  const head = commitId(record(branch.commit ?? {}).sha);
  if (!head || head === sha) return undefined;
  const compare = record(await get(repository, `${repo}/compare/${encodeURIComponent(mergeCommitSha)}...${encodeURIComponent(head)}?per_page=1`));
  return compare.status === "ahead" ? head : undefined;
}

/**
 * The target branch's head, when it is newer than `sha` and contains the
 * merge commit. Asked only when a build was cancelled, so at most a few times
 * per merge. If a cached branch head would stop following (because it matches
 * `sha` or no longer contains the merge), re-reads fresh from the forge before
 * giving up.
 */
async function readNewerBranchHead(get: MergeBuildGet, target: MergeBuildTarget, sha: string): Promise<string | undefined> {
  let fromCache = false;
  const head = await readBranchHeadForMerge(get, target, sha, {
    onCacheHit: () => { fromCache = true; },
  });
  if (head || !fromCache) return head;
  return await readBranchHeadForMerge(get, target, sha, { bypassCache: true });
}

/** The forge answered that a ref, or a comparison of two, does not exist. */
function isGoneForgeError(error: unknown): boolean {
  return error instanceof Error && "code" in error && (error.code === "not_found" || error.code === "rejected");
}

/** A full commit id from a provider, else undefined. */
function commitId(value: unknown): string | undefined {
  return typeof value === "string" && /^[0-9a-f]{40}([0-9a-f]{24})?$/i.test(value) ? value.toLowerCase() : undefined;
}

function githubId(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : undefined;
}

/** Accept run links only for this repository. Job links keep their original destination. */
function githubWorkflowLink(repoUrl: string, url: string): { url: string; attempt?: number } | undefined {
  const prefix = `${repoUrl}/actions/runs/`;
  if (!url.toLowerCase().startsWith(prefix.toLowerCase())) return undefined;
  const match = url.slice(prefix.length).match(/^([1-9]\d{0,15})(?:\/attempts\/([1-9]\d*))?(?:\/job\/[1-9]\d*)?\/?$/);
  const id = githubId(Number(match?.[1]));
  return id ? { url: `${prefix}${id}`, ...match?.[2] ? { attempt: Number(match[2]) } : {} } : undefined;
}

function githubRunsPath(repository: ForgeRepository, sha: string): string {
  const repoPath = `repos/${encodeURIComponent(repository.owner)}/${encodeURIComponent(repository.repo)}`;
  return `${repoPath}/actions/runs?head_sha=${encodeURIComponent(sha)}&per_page=100`;
}

export const MERGE_BUILD_WORKFLOW_DETAILS_MS = 750;

/** Optional report enrichment for a settled failure. The poller delivers it outside its read loop. */
export function readMergeBuildWorkflowDetails(get: MergeBuildGet, repository: ForgeRepository,
  observation: ThreadDependencyMergeBuildObservation, previous?: ThreadDependencyMergeBuildObservation):
  Promise<ThreadDependencyMergeBuildObservation> | undefined {
  const { failedChecks, mergeCommitSha } = observation;
  const sha = observation.followedSha ?? mergeCommitSha;
  const startedAt = observation.followedAt ?? observation.mergedAt
    ?? (previous?.mergeCommitSha === mergeCommitSha ? previous?.mergedAt : undefined);
  if (repository.provider !== "github" || observation.conclusion !== "failure" || !sha || startedAt === undefined
    || observation.checkedAt - startedAt < MERGE_BUILD_SETTLE_MS
    || !failedChecks?.some((check) => check.workflowRun || check.githubCheckSuiteId)) return undefined;
  return enrichGithubWorkflowDetails(get, repository, observation, sha, failedChecks);
}

async function enrichGithubWorkflowDetails(get: MergeBuildGet, repository: ForgeRepository,
  observation: ThreadDependencyMergeBuildObservation, sha: string, failed: FailedCheck[]): Promise<ThreadDependencyMergeBuildObservation> {
  const controller = new AbortController();
  const deadline = Promise.withResolvers<undefined>();
  const timer = setTimeout(() => {
    deadline.resolve(undefined);
    controller.abort();
  }, MERGE_BUILD_WORKFLOW_DETAILS_MS);
  timer.unref?.();
  let index: GithubWorkflowIndex | undefined;
  try {
    index = await Promise.race([githubWorkflows(get, repository, sha, { signal: controller.signal }), deadline.promise]);
  } catch {
    return observation;
  } finally {
    clearTimeout(timer);
  }
  if (!index) return observation;
  const { byUrl, bySuite } = index;
  const failedChecks = failed.map((check) => {
    const run = check.workflowRun ? byUrl.get(check.workflowRun.url) : bySuite.get(check.githubCheckSuiteId ?? 0);
    return run ? { ...check, workflowRun: run.details } : check;
  });
  return { ...observation, failedChecks };
}

type GithubRun = {
  details: WorkflowRun;
  suite?: number;
  attempt?: number;
  status: unknown;
  conclusion: unknown;
};
type GithubWorkflowIndex = { byUrl: Map<string, GithubRun>; bySuite: Map<number, GithubRun | null> };

/** Share the index across watches and optional enrichment, only for this response. */
async function githubWorkflows(get: MergeBuildGet, repository: ForgeRepository, sha: string,
  options: MergeBuildGetOptions): Promise<GithubWorkflowIndex> {
  let snapshot: MergeBuildSnapshot | undefined;
  const body = await get(repository, githubRunsPath(repository, sha), {
    ...options, onSnapshot: (value) => { snapshot = value; },
  });
  if (snapshot?.workflows) return snapshot.workflows;
  const index = indexGithubWorkflows(body, repositoryUrl(repository), sha.toLowerCase());
  if (snapshot) snapshot.workflows = index;
  return index;
}

function indexGithubWorkflows(body: unknown, repoUrl: string, sha: string): GithubWorkflowIndex {
  const byUrl = new Map<string, GithubRun>();
  const bySuite = new Map<number, GithubRun | null>();
  const ambiguous = new Set<string>();
  for (const row of list(record(body).workflow_runs).slice(0, 100)) {
    const id = githubId(row.id);
    if (!id || commitId(row.head_sha) !== sha) continue;
    const url = `${repoUrl}/actions/runs/${id}`;
    const previous = byUrl.get(url);
    const attempt = githubId(row.run_attempt);
    // An unnumbered attempt could be newer than every numbered row. Its
    // labels are still useful, but its outcome cannot settle a watch.
    if (!attempt || previous?.attempt === attempt) ambiguous.add(url);
    if (previous && (previous.attempt ?? 0) >= (attempt ?? 0)) continue;
    const name = label(row.name);
    const event = label(row.event, 40);
    byUrl.set(url, {
      details: { url, ...name ? { name } : {}, ...event ? { event } : {} },
      suite: githubId(row.check_suite_id), attempt, status: row.status, conclusion: row.conclusion,
    });
  }
  for (const [url, run] of byUrl) {
    if (ambiguous.has(url)) run.attempt = undefined;
    if (run.suite) bySuite.set(run.suite, bySuite.has(run.suite) ? null : run);
  }
  return { byUrl, bySuite };
}

type QueuedAction = { check: Check; sha?: string; links: ReturnType<typeof githubWorkflowLink>[] };

/**
 * A workflow can finish without GitHub ever starting or concluding its queued
 * jobs. Read the current attempts in one request shared with report enrichment.
 * Never use the overall SHA result, a job name, or a different suite's failure.
 */
async function reconcileQueuedActions(get: MergeBuildGet, repository: ForgeRepository, sha: string,
  queued: QueuedAction[], checks: Check[], after: number): Promise<Check[]> {
  const { bySuite, byUrl } = await githubWorkflows(get, repository, sha, { after }).catch(() => {
    // A denied/missing Actions listing doesn't mean the merge commit is gone.
    throw new Error("Could not read GitHub Actions runs for queued merge checks.");
  });
  const queuedSuites = new Set<number>();
  for (const action of queued) {
    const suite = action.check.githubCheckSuiteId;
    const run = suite ? bySuite.get(suite) : undefined;
    if (!suite || !run?.attempt || action.sha !== sha.toLowerCase()
      || action.links.some((ref) => ref && (ref.url !== run.details.url || (ref.attempt !== undefined && ref.attempt !== run.attempt)))) {
      throw new Error("Could not match queued merge checks to a current GitHub Actions run.");
    }
    queuedSuites.add(suite);
  }

  // A sibling's check may still show its previous attempt while the new
  // attempt is active. Only consider workflows represented by these checks.
  const resolved = new Map<number, Check>();
  for (const check of checks) {
    const suite = check.githubCheckSuiteId;
    const run = suite && bySuite.has(suite) ? bySuite.get(suite) : check.workflowRun && byUrl.get(check.workflowRun.url);
    if (run === undefined) continue;
    if (!run?.attempt || !run.status || typeof run.status !== "string") {
      throw new Error("Ambiguous GitHub Actions attempt for merge checks.");
    }
    if (run.status !== "completed") return checks;
    const owner = run.suite;
    if (!owner || resolved.has(owner)) continue;
    const conclusion = run.conclusion;
    if (typeof conclusion !== "string" || !(FAILED.has(conclusion) || CANCELLED.has(conclusion)
      || PASSED.has(conclusion) || SKIPPED.has(conclusion))) {
      throw new Error("GitHub Actions completed without a recognized merge build conclusion.");
    }
    // Keep actual job evidence. An already finished sibling may have a
    // newer failure or cancellation that its check rows don't show yet.
    const queuedHere = queuedSuites.has(owner);
    if (!queuedHere && !FAILED.has(conclusion) && !CANCELLED.has(conclusion)) continue;
    resolved.set(owner, {
      name: `Workflow ${conclusion} (attempt ${run.attempt}${queuedHere ? ", checks still queued" : ""})`,
      url: run.details.url, githubCheckSuiteId: owner, workflowRun: run.details, state: classify(conclusion),
    });
  }
  if (!resolved.size) return checks;
  const remaining = checks.filter((check) => check.state !== "queued" || !resolved.has(check.githubCheckSuiteId ?? 0));
  for (const check of remaining) {
    // Preserve the more specific job evidence when the run already has a failed check.
    if (check.githubCheckSuiteId && (check.state === "failed"
      || (check.state === "cancelled" && resolved.get(check.githubCheckSuiteId)?.state === "cancelled"))) {
      resolved.delete(check.githubCheckSuiteId);
    }
  }
  return [...remaining, ...resolved.values()];
}

async function readGithubChecks(get: MergeBuildGet, target: MergeBuildTarget, sha: string,
  settled: boolean): Promise<Check[]> {
  const { repository } = target;
  const repoPath = `repos/${encodeURIComponent(repository.owner)}/${encodeURIComponent(repository.repo)}`;
  const commit = `${repoPath}/commits/${encodeURIComponent(sha)}`;
  const repoUrl = repositoryUrl(repository);
  const fallback = `${repoUrl}/commit/${sha}`;
  let checks: Check[] = [];
  const queued: QueuedAction[] = [];
  // Cached pages can expire independently. A listing started before any of
  // these pages finished may describe a prior attempt of the very same run.
  let latestPage = 0;
  for (let page = 1; page <= MAX_CHECK_PAGES; page++) {
    const body = record(await get(repository, `${commit}/check-runs?filter=latest&per_page=100&page=${page}`, {
      onSnapshot: ({ completed }) => { latestPage = Math.max(latestPage, completed); },
    }));
    const rows = list(body.check_runs);
    for (const row of rows) {
      const status = typeof row.status === "string" ? row.status : "queued";
      const conclusion = typeof row.conclusion === "string" ? row.conclusion : undefined;
      const check: Check = {
        name: label(row.name) ?? "check",
        url: link(row.html_url ?? row.details_url, fallback),
        state: status !== "completed" ? (status === "in_progress" ? "running" : "queued") : classify(conclusion ?? "unknown"),
      };
      if (optionalRecord(row.app)?.slug === "github-actions") {
        const links = [githubWorkflowLink(repoUrl, check.url), githubWorkflowLink(repoUrl, link(row.details_url, fallback))];
        const ref = links[0] ?? links[1];
        if (check.state === "queued") queued.push({ check, sha: commitId(row.head_sha), links });
        else if (ref) check.workflowRun = { url: ref.url };
        const suite = githubId(optionalRecord(row.check_suite)?.id);
        if (suite) check.githubCheckSuiteId = suite;
      }
      checks.push(check);
    }
    if (rows.length < 100 || typeof body.total_count !== "number" || checks.length >= body.total_count) break;
  }
  // Keep the cheap path while any other check is genuinely unfinished.
  if (settled && queued.length && !checks.some((check) => check.state === "running")
    && queued.length === checks.filter((check) => check.state === "queued").length) {
    checks = await reconcileQueuedActions(get, repository, sha, queued, checks, latestPage);
  }
  if (checks.some((check) => check.state === "running" || check.state === "queued")) {
    return checks;
  }
  // Commit statuses from other CI systems. The combined endpoint lists the
  // latest status per context.
  const combined = record(await get(repository, `${commit}/status?per_page=100`));
  for (const row of list(combined.statuses ?? [])) {
    const state = typeof row.state === "string" ? row.state : "pending";
    checks.push({
      name: label(row.context) ?? "status",
      url: link(row.target_url, fallback),
      state: state === "pending" ? "running" : classify(state),
    });
  }
  return checks;
}

/** GitLab: each pipeline for `sha` (the merge commit, or a followed head) on the target branch is one check. */
async function readGitlabPipelines(get: MergeBuildGet, target: MergeBuildTarget, sha: string): Promise<Check[]> {
  const { repository, baseBranch } = target;
  const query = new URLSearchParams({ sha, per_page: "20" });
  if (baseBranch) query.set("ref", baseBranch);
  const rows = list(await get(repository, `projects/${encodeURIComponent(`${repository.owner}/${repository.repo}`)}/pipelines?${query}`));
  const fallback = `${repositoryUrl(repository)}/-/commit/${sha}`;
  return rows.map((row) => {
    const status = typeof row.status === "string" ? row.status : "pending";
    const state: Check["state"] = ["created", "waiting_for_resource", "preparing", "pending", "scheduled"].includes(status) ? "queued"
      : status === "running" ? "running"
        // A pipeline that stops at a manual job has nothing left to run by itself.
        : status === "manual" ? "skipped" : classify(status);
    return { name: `Pipeline ${typeof row.id === "number" ? row.id : ""}`.trim(), url: link(row.web_url, fallback), state };
  });
}

function classify(conclusion: string): Check["state"] {
  if (FAILED.has(conclusion)) return "failed";
  if (CANCELLED.has(conclusion)) return "cancelled";
  if (SKIPPED.has(conclusion)) return "skipped";
  if (PASSED.has(conclusion)) return "passed";
  // An unknown finished conclusion is not a pass.
  return "failed";
}

function observe(target: MergeBuildTarget, checks: Check[], now: number,
  follow?: { sha: string; at: number; count: number }): ThreadDependencyMergeBuildObservation {
  const count = (state: Check["state"]) => checks.filter((check) => check.state === state).length;
  const counts = {
    total: checks.length, passed: count("passed"), failed: count("failed"), cancelled: count("cancelled"),
    running: count("running"), queued: count("queued"), skipped: count("skipped"),
  };
  const finished = counts.running === 0 && counts.queued === 0;
  const failedChecks = checks.filter((check) => check.state === "failed").slice(0, MAX_FAILED_CHECKS)
    .map(({ name, url, workflowRun, githubCheckSuiteId }) => ({
      name, url, ...workflowRun ? { workflowRun } : {}, ...githubCheckSuiteId ? { githubCheckSuiteId } : {},
    }));
  return {
    mergeCommitSha: target.mergeCommitSha,
    ...target.baseBranch ? { baseBranch: target.baseBranch } : {},
    ...target.mergedAt !== undefined ? { mergedAt: target.mergedAt } : {},
    ...follow ? { followedSha: follow.sha, followedAt: follow.at, follows: follow.count } : {},
    status: checks.length === 0 ? "no_checks" : finished ? "completed" : "running",
    ...checks.length && finished
      ? { conclusion: counts.failed ? "failure" as const : counts.cancelled ? "cancelled" as const : "success" as const }
      : {},
    checks: counts,
    ...failedChecks.length ? { failedChecks } : {},
    checkedAt: now,
  };
}

/**
 * The evidence for a `merge_build` prerequisite. `pr` is the same condition
 * evaluated as `pr_merged`: until the PR merges, the wait reads exactly as a
 * merge wait. After it, a fired outcome is final and the waiting evidence is
 * constant, so checks write nothing; the latest observation lives in memory.
 */
export function evaluateMergeBuildCondition(condition: ThreadDependencyCondition, pr: ThreadDependencyEvidence,
  observation: ThreadDependencyMergeBuildObservation | undefined, previous: ThreadDependencyEvidence | undefined,
  now: number): ThreadDependencyEvidence {
  if (previous && previous.state !== "waiting") return previous;
  if (pr.state === "failed") return { ...pr, condition };
  if (pr.state === "waiting") {
    // A merge seen once is not undone by a later read that lost the PR.
    if (previous?.reason !== MERGE_BUILD_WAITING_REASON) return { ...pr, condition };
  }
  const prFields = { ...pr.prUrl ?? previous?.prUrl ? { prUrl: pr.prUrl ?? previous?.prUrl } : {}, ...pr.headSha ?? previous?.headSha ? { headSha: pr.headSha ?? previous?.headSha } : {} };
  const waiting: ThreadDependencyEvidence = { condition, state: "waiting", reason: MERGE_BUILD_WAITING_REASON, observedAt: now, ...prFields };
  if (!observation) return waiting;
  const fired = (state: "satisfied" | "failed", reason: string): ThreadDependencyEvidence => ({
    condition, state, reason, observedAt: now, ...prFields, mergeBuild: observation,
  });
  const branch = observation.baseBranch ? ` on ${observation.baseBranch}` : "";
  const commit = observation.mergeCommitSha ? ` ${observation.mergeCommitSha.slice(0, 12)}` : "";
  if (observation.error) {
    if (observation.errorCode === "not_found" && (observation.errorChecks ?? 0) >= MERGE_BUILD_GONE_CHECKS) {
      return fired("failed", `Merge build can no longer be read: ${observation.error}`);
    }
    if (observation.failingSince !== undefined && observation.checkedAt - observation.failingSince >= MERGE_BUILD_UNREADABLE_MS) {
      return fired("failed", `Merge build could not be read for 24 hours: ${observation.error}`);
    }
    return waiting;
  }
  // A followed build's windows run from when it was followed: its push came
  // after the merge, and its checks start after that.
  const startedAt = observation.followedAt ?? observation.mergedAt;
  const since = startedAt === undefined ? Number.POSITIVE_INFINITY : observation.checkedAt - startedAt;
  const followed = observation.followedSha ? ` (followed to ${observation.followedSha.slice(0, 12)} after a newer push cancelled the merge build)` : "";
  if (observation.status === "no_checks") {
    return since >= MERGE_BUILD_NO_CHECKS_MS
      ? fired("failed", observation.followedSha
        ? `No checks reported on ${observation.followedSha.slice(0, 12)}${branch} within ${MERGE_BUILD_NO_CHECKS_MS / 60_000} minutes of following it after a newer push cancelled the merge build`
        : `No checks reported on merge commit${commit}${branch} within ${MERGE_BUILD_NO_CHECKS_MS / 60_000} minutes`)
      : waiting;
  }
  if (observation.status !== "completed" || since < MERGE_BUILD_SETTLE_MS) return waiting;
  const checks = observation.checks;
  if (observation.conclusion === "failure") {
    const names = (observation.failedChecks ?? []).map((check) => check.name).join(", ").slice(0, 300);
    return fired("failed", `Merge build failed${branch}${followed}: ${checks?.failed ?? 0} of ${checks?.total ?? 0} checks failed${names ? ` (${names})` : ""}`);
  }
  if (observation.conclusion === "cancelled") {
    // Only the follow limit stops a follow; otherwise no newer head held the merge.
    const follows = observation.follows ?? 0;
    return fired("satisfied", follows >= THREAD_DEPENDENCY_MERGE_BUILD_MAX_FOLLOWS
      ? `Merge build cancelled${branch}${followed}: ${checks?.cancelled ?? 0} checks cancelled, none failed; stopped following after ${follows} newer builds`
      : `Merge build cancelled${branch}${followed}: ${checks?.cancelled ?? 0} checks cancelled, none failed; no newer build on the branch contains the merge`);
  }
  return fired("satisfied", `Merge build passed${branch}${followed}: ${checks?.passed ?? 0} of ${checks?.total ?? 0} checks passed`);
}

/** The lines a continuation prompt adds for a fired merge build. */
export function describeMergeBuildObservation(observation: ThreadDependencyMergeBuildObservation): string[] {
  const lines = observation.followedSha
    ? [
      `  Merge commit ${observation.mergeCommitSha ?? "unknown"}${observation.baseBranch ? ` on ${observation.baseBranch}` : ""}: its build was cancelled by a newer push`,
      `  Followed build ${observation.followedSha}, which contains the merge: ${observation.status}${observation.conclusion ? `, ${observation.conclusion}` : ""}`,
    ]
    : [`  Merge commit ${observation.mergeCommitSha ?? "unknown"}${observation.baseBranch ? ` on ${observation.baseBranch}` : ""}: ${observation.status}${observation.conclusion ? `, ${observation.conclusion}` : ""}`];
  const checks = observation.checks;
  if (checks) {
    const parts = ([["passed", checks.passed], ["failed", checks.failed], ["cancelled", checks.cancelled], ["running", checks.running], ["queued", checks.queued], ["skipped", checks.skipped]] as const)
      .filter(([, count]) => count > 0).map(([name, count]) => `${count} ${name}`);
    lines.push(`  Checks: ${parts.length ? parts.join(", ") : "none reported"}`);
  }
  lines.push(...describeMergeBuildFailedChecks(observation));
  if (observation.error) lines.push(`  Last check failed: ${observation.error}`);
  return lines;
}

export function mergeBuildFailedCheckGroups(observation: ThreadDependencyMergeBuildObservation): { heading: string; jobs: string[] }[] {
  const groups = new Map<string | undefined, FailedCheck[]>();
  for (const check of observation.failedChecks ?? []) {
    const key = check.workflowRun?.url;
    const group = groups.get(key);
    if (group) group.push(check);
    else groups.set(key, [check]);
  }
  return [...groups.values()].map((group) => {
    const run = group[0]!.workflowRun;
    return {
      heading: run
        ? `${run.name ?? "GitHub Actions run"}${run.event ? ` (${run.event})` : ""}: ${run.url}`
        : "Workflow unknown",
      jobs: group.map((check) => `    - ${check.name}: ${check.url}`),
    };
  });
}

/** Include a heading only with a complete job link and reserve room for the omitted count. */
export function formatMergeBuildFailedChecks(groups: ReturnType<typeof mergeBuildFailedCheckGroups>, total: number,
  maxLength = Number.POSITIVE_INFINITY): string[] {
  const lines: string[] = [];
  let length = 0;
  let shown = 0;
  const omittedLine = (count: number) => `  ${count} more failed ${count === 1 ? "check" : "checks"}`;
  for (const { heading, jobs } of groups) {
    let nextHeading = `  ${heading}`;
    for (const job of jobs) {
      const addition = (nextHeading ? nextHeading.length + 1 : 0) + job.length;
      const omitted = total - shown - 1;
      const reserve = omitted > 0 ? omittedLine(omitted).length + 1 : 0;
      if (length + addition + (lines.length ? 1 : 0) + reserve > maxLength) continue;
      if (nextHeading) lines.push(nextHeading);
      lines.push(job);
      length += addition + (shown ? 1 : 0);
      nextHeading = "";
      shown++;
    }
  }
  if (total > shown && length + (lines.length ? 1 : 0) + omittedLine(total - shown).length <= maxLength) {
    lines.push(omittedLine(total - shown));
  }
  return lines;
}

function describeMergeBuildFailedChecks(observation: ThreadDependencyMergeBuildObservation): string[] {
  return formatMergeBuildFailedChecks(mergeBuildFailedCheckGroups(observation), observation.checks?.failed ?? 0);
}

/** Diagnostic instructions shared by single and coalesced failure wakes. */
export function mergeBuildFailureGuidance(evidence: readonly ThreadDependencyEvidence[]): string[] {
  const failed = evidence.filter((entry) => entry.condition.when === "merge_build" && entry.state === "failed");
  return [
    ...failed.some(({ mergeBuild }) => mergeBuild?.conclusion === "failure" && !mergeBuild.error)
      ? [
        "Report what failed in each workflow run. Inspect the linked jobs' steps and logs. If they show that an aggregate check reported another job's failure, name the aggregate and cite the underlying job separately from failures in other runs.",
        "If CI passed on the PR head, check whether a comparable job ran there. Compare its workflow and inputs with the job on the observed target-branch commit and the previous target-branch build. A comparable passing job supports hypotheses such as an interaction with changes already on the target branch or a difference in the push workflow. Attribute a cause only when evidence confirms it, and label any remaining hypothesis as unconfirmed.",
        "Make repairs in a new branch and PR only if the operator already authorized that.",
      ]
      : [],
    ...failed.some(({ mergeBuild }) => mergeBuild?.followedSha)
      ? ["A newer push cancelled the merge commit's own build, so the followed checks are from a later commit on the branch. A failure may come from a change pushed after this merge."]
      : [],
  ];
}

/**
 * Folds one check into the last. A failed check keeps what the last good one
 * saw, for display, and counts the failures that decide when a wait gives up.
 */
export function mergeMergeBuildCheck(previous: ThreadDependencyMergeBuildObservation | undefined,
  observation: ThreadDependencyMergeBuildObservation): ThreadDependencyMergeBuildObservation {
  if (!observation.error) {
    // Without the forge's merge time, the first check stands in for it, so
    // the settle and no-checks windows still run instead of passing at once.
    return observation.mergedAt !== undefined ? observation
      : { ...observation, mergedAt: previous?.mergedAt ?? observation.checkedAt };
  }
  const streak = previous?.error && observation.checkedAt - previous.checkedAt <= STREAK_GAP_MS ? previous : undefined;
  const base: ThreadDependencyMergeBuildObservation = { ...previous ?? observation };
  delete base.errorCode;
  return {
    ...base,
    error: observation.error,
    ...observation.errorCode ? { errorCode: observation.errorCode } : {},
    errorChecks: streak && streak.errorCode === observation.errorCode ? (streak.errorChecks ?? 1) + 1 : 1,
    failingSince: streak?.failingSince ?? observation.checkedAt,
    checkedAt: observation.checkedAt,
  };
}
