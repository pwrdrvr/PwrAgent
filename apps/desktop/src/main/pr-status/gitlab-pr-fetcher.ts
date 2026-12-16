import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import type { DesktopGlabDiscoverySnapshot } from "@pwragent/shared/contracts/settings";
import type { GlabStatus, PrMergeMethod, PrSummary, ThreadPullRequestMergeTarget } from "@pwragent/shared/contracts/navigation";
import type { ThreadTodoMergeMethod } from "@pwragent/shared/contracts/thread-todos";
import { FORGE_PRODUCTS } from "@pwragent/shared/forge-product";
import { describeMergeQueueState, isMergeQueueActive } from "@pwragent/shared/pr-merge-queue";
import { buildPwrAgentChildProcessEnv } from "../child-process-env";
import { discoverGlabCommands } from "../settings/glab-discovery";
import { getDesktopSettingsService } from "../settings/desktop-settings-singleton";
import { assertStackMergeAllowed } from "../stacks/stack-merge-guard";
import { resolveGitLabReposForDirectory } from "./git-remote";
import { ForgeReadError } from "./forge-tool-contract";
import { FORGE_JSON_MAX_BYTES, FORGE_LOG_MAX_BYTES } from "./forge-read-limits";
import { ForgeRequestQueueFull, ForgeRequestSlots } from "./forge-request-slots";
import { getForgeHostRegistry } from "./forge-host-registry";
import type { GitLabTerminalPayload } from "./pr-terminal-details";
import { gitlabMergeTrainStatus } from "./pr-merge-queue";
import { readsHandsOffLabels } from "./hands-off-label-repositories";
import type { ThreadPullRequestMergeResult } from "./thread-pull-request-merge";

const execFileAsync = promisify(execFile);
/** How long a project whose merge train setting could not be read waits before it is asked again. */
const MERGE_TRAIN_RETRY_MS = 60 * 60_000;
const GRAPHQL_COMPATIBILITY_RETRY_MS = 60 * 60_000;
const DEFERRED_OBSERVATION_TTL_MS = 60_000;
/** Diff stats are read once per MR head; this many heads stay remembered. */
const MAX_DIFF_STATS = 512;
/** How long a head whose diff stats could not be read waits before it is asked again. */
const DIFF_STATS_RETRY_MS = 10 * 60_000;
/** GitLab prepares a pushed head's diff in seconds; ask again soon, not in ten minutes. */
const DIFF_STATS_PREPARING_RETRY_MS = 60_000;
const MAX_DEFERRED_OBSERVATIONS = 64;
/** Concurrent `glab` subprocesses admitted at once. */
const API_CONCURRENCY = 3;
export class GitLabReadError extends Error {
  /** `reason` is GitLab's own explanation from a JSON error body, never raw CLI output. */
  constructor(readonly status: number, readonly retryAt?: number, readonly reason?: string) {
    super(status === 413 ? "GitLab response exceeds the download limit (16 MiB logs, 2 MiB metadata). Open the source URL for the full content." : reason ? `GitLab returned HTTP ${status}: ${reason}` : `GitLab returned HTTP ${status}. Check host login, read_api permission and project/job access.`);
  }
}

/** GitLab's `message`/`error` field, flattened. Its shape varies by endpoint. */
function readGitLabErrorReason(body: string): string | undefined {
  try {
    const payload = JSON.parse(body.slice(0, 64 * 1024)) as { message?: unknown; error?: unknown; error_description?: unknown };
    const flatten = (value: unknown): string[] => typeof value === "string" ? [value]
      : Array.isArray(value) ? value.flatMap(flatten)
      : value && typeof value === "object" ? Object.entries(value).flatMap(([key, item]) => flatten(item).map((text) => `${key} ${text}`))
      : [];
    const reason = [...flatten(payload.message), ...flatten(payload.error), ...flatten(payload.error_description)].join("; ");
    return reason ? reason.slice(0, 600) : undefined;
  } catch {
    return undefined;
  }
}

/** Parse only transport metadata; raw CLI errors may contain credentials. */
function gitLabRetryDeadline(status: number, headers: string): number | undefined {
  const now = Date.now();
  const retry = headers.match(/^retry-after:\s*([^\r\n]+)/im)?.[1];
  const delay = retry && Number.isFinite(Number(retry)) ? now + Number(retry) * 1000 : Date.parse(retry ?? "");
  const reset = Number(headers.match(/^(?:ratelimit-reset|x-ratelimit-reset):\s*(\d+)/im)?.[1]) * 1000;
  return status === 429 ? Math.max(now + 60_000, reset || 0, delay || 0) : delay || undefined;
}

function readApiBody(output: string): string {
  const status = output.match(/^HTTP\/[\d.]+ (\d{3})[^\r\n]*\r?\n/i);
  if (!status) return output;
  const boundary = output.match(/\r?\n\r?\n/);
  const header = boundary ? output.slice(0, boundary.index) : output;
  const code = Number(status[1]);
  if (code >= 400) {
    throw new GitLabReadError(code, gitLabRetryDeadline(code, header));
  }
  return boundary ? output.slice(boundary.index! + boundary[0].length) : output;
}

export type GitLabRef = { host: string; owner: string; repo: string; number: number };

/** Admission and deferred cadence are owned by the background scheduler. */
export type GitLabPollRequest = {
  takeFirstRequestToken: () => boolean;
  defer: (iid: number, retryAt?: number) => void;
  recordObservation?: (pr: PrSummary, fetchedAt: number) => void;
};

type GitLabPollRoute = { command: string; takeToken: () => boolean };
type GitLabApiOptions = {
  reportFailure?: boolean;
  signal?: AbortSignal;
  raw?: boolean;
  includeHeaders?: boolean;
  poll?: GitLabPollRoute;
  query?: string;
  onStarted?: (startedAt: number) => void;
  /** Budgeted like a status read, but its failure says nothing about the host. */
  quiet?: boolean;
};

export class GitLabBudgetDeferred extends Error {
  constructor() { super("PR status refresh budget is temporarily exhausted."); }
}

function gitLabAdmissionDeferred(error: unknown): boolean {
  return error instanceof GitLabBudgetDeferred || error instanceof ForgeRequestQueueFull;
}

function providerRetryAt(error: unknown): number | undefined {
  return error instanceof GitLabReadError ? error.retryAt : undefined;
}

export function parseGitLabMrUrl(value: string): GitLabRef | undefined {
  try {
    const url = new URL(value);
    if (url.protocol !== "https:" || url.username || url.password || url.hostname === "github.com") return undefined;
    const match = url.pathname.match(/^\/(.+?)\/(?:-\/)?merge_requests\/(\d+)\/?$/);
    if (!match) return undefined;
    const parts = match[1]!.split("/");
    const repo = parts.pop();
    const number = Number(match[2]);
    if (!repo || !parts.length || parts.some((part) => !part) || !Number.isSafeInteger(number) || number < 1) return undefined;
    return { host: url.host.toLowerCase(), owner: parts.join("/"), repo, number };
  } catch {
    return undefined;
  }
}

/**
 * Parse a GitLab MR URL for an explicit merge action, allowing web tab
 * subpaths (e.g. `/diffs`, `/commits`) while keeping `parseGitLabMrUrl`'s
 * HTTPS, no-credentials, and non-github.com checks.
 */
function parseGitLabMrMergeUrl(value: string): GitLabRef | undefined {
  try {
    const url = new URL(value);
    if (url.protocol !== "https:" || url.username || url.password || url.hostname === "github.com") return undefined;
    const match = url.pathname.match(/^\/(.+?)\/(?:-\/)?merge_requests\/(\d+)(?:\/.*)?$/);
    if (!match) return undefined;
    const parts = match[1]!.split("/");
    const repo = parts.pop();
    const number = Number(match[2]);
    if (!repo || !parts.length || parts.some((part) => !part) || !Number.isSafeInteger(number) || number < 1) return undefined;
    return { host: url.host.toLowerCase(), owner: parts.join("/"), repo, number };
  } catch {
    return undefined;
  }
}

function awaitWithSignal<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) return Promise.reject(signal.reason ?? new Error("Aborted"));
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason ?? new Error("Aborted"));
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => { signal.removeEventListener("abort", onAbort); resolve(value); },
      (error: unknown) => { signal.removeEventListener("abort", onAbort); reject(error); },
    );
  });
}

export type GitLabMrPayload = {
  iid: number;
  web_url: string;
  state: string;
  title?: string;
  draft?: boolean;
  source_branch?: string;
  target_branch?: string;
  sha?: string;
  detailed_merge_status?: string;
  has_conflicts?: boolean;
  created_at?: string;
  merged_at?: string;
  closed_at?: string;
  /** REST sends label names; the poll sends them only when it asked. */
  labels?: string[];
  /** REST detail includes whether the authenticated user can merge this MR. */
  user?: { can_merge?: boolean | null } | null;
  head_pipeline?: { status?: string; web_url?: string; sha?: string; ref?: string; project_id?: number } | null;
  /**
   * GraphQL only: GitLab's REST detail has no line counts. Null when the poll
   * asked and GitLab had none yet, so the observation needs no read of its own.
   */
  diff_stats?: GitLabDiffStats | null;
};

/** GitLab's `diffStatsSummary` and `commitCount`, under `PrSummary`'s names. */
export type GitLabDiffStats = {
  additions?: number;
  deletions?: number;
  changedFiles?: number;
  commitCount?: number;
};

type GitLabDiffStatsNode = {
  diffHeadSha?: string | null;
  commitCount?: number | null;
  diffStatsSummary?: { additions?: number | null; deletions?: number | null; fileCount?: number | null } | null;
};

function readGitLabCount<K extends keyof GitLabDiffStats>(value: unknown, key: K): Partial<Record<K, number>> {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) return {};
  return { [key]: Math.trunc(value) } as Record<K, number>;
}

/**
 * All or nothing, keyed on the line counts. GitLab answers null while it
 * prepares a new head's diff; a card that showed part of the diff, or a
 * commit count one read and not the next, would misstate it.
 */
export function readGitLabDiffStats(node: GitLabDiffStatsNode): GitLabDiffStats | undefined {
  const summary = node.diffStatsSummary;
  const additions = readGitLabCount(summary?.additions, "additions");
  const deletions = readGitLabCount(summary?.deletions, "deletions");
  if (additions.additions === undefined || deletions.deletions === undefined) return undefined;
  return {
    ...additions,
    ...deletions,
    ...readGitLabCount(summary?.fileCount, "changedFiles"),
    ...readGitLabCount(node.commitCount, "commitCount"),
  };
}

function diffStatsKey(host: string, project: string, iid: number, head: string): string {
  return JSON.stringify([host.toLowerCase(), project.toLowerCase(), iid, head]);
}

type GitLabDiffStatsGraphql = {
  data?: { project?: { mergeRequest?: GitLabDiffStatsNode | null } | null };
  errors?: Array<{ message?: string; extensions?: { code?: string } }>;
};

/** The single-MR read for an observation the poll did not supply stats for. */
export function diffStatsQuery(project: string, iid: number): string {
  return `query PwrAgentMergeRequestDiffStats {
    project(fullPath: ${JSON.stringify(project)}) {
      mergeRequest(iid: ${JSON.stringify(String(iid))}) {
        diffHeadSha commitCount diffStatsSummary { additions deletions fileCount }
      }
    }
  }`;
}

type GitLabProjectMergeSettings = {
  mergeTrainsEnabled: boolean;
  allowedMergeMethods?: PrMergeMethod[];
};

function readGitLabAllowedMergeMethods(squashOption: unknown): PrMergeMethod[] | undefined {
  if (squashOption === "never") return ["merge"];
  if (squashOption === "always") return ["squash"];
  if (squashOption === "default_on" || squashOption === "default_off") return ["squash", "merge"];
  return undefined;
}

type GitLabThreadMergeObserver = (
  thread: ThreadPullRequestMergeTarget,
  url: string,
  run: () => Promise<ThreadPullRequestMergeResult>,
) => Promise<ThreadPullRequestMergeResult>;

let observeGitLabThreadMerge: GitLabThreadMergeObserver | undefined;

export function setGitLabThreadMergeObserver(observer: GitLabThreadMergeObserver | undefined): void {
  observeGitLabThreadMerge = observer;
}

type GitLabObservation = {
  payload: GitLabMrPayload;
  fetchedAt: number;
  verifiedSourceHead?: string | null;
  expiresAt?: number;
};

function compactMrPayload(payload: GitLabMrPayload): GitLabMrPayload {
  const { iid, web_url, state, title, draft, source_branch, target_branch, sha,
    detailed_merge_status, has_conflicts, created_at, merged_at, closed_at, labels, user, head_pipeline,
    diff_stats } = payload;
  return {
    iid, web_url, state, title, draft, source_branch, target_branch, sha,
    detailed_merge_status, has_conflicts, created_at, merged_at, closed_at,
    ...(diff_stats !== undefined ? { diff_stats: diff_stats && { ...diff_stats } } : {}),
    ...(Array.isArray(labels) ? { labels: labels.filter((label) => typeof label === "string") } : {}),
    ...(typeof user?.can_merge === "boolean" ? { user: { can_merge: user.can_merge } } : {}),
    head_pipeline: head_pipeline ? {
      status: head_pipeline.status, sha: head_pipeline.sha, ref: head_pipeline.ref,
      project_id: head_pipeline.project_id, web_url: head_pipeline.web_url,
    } : head_pipeline,
  };
}

type GitLabPollNode = {
  iid: string;
  webUrl: string;
  state: string;
  title: string;
  draft: boolean;
  sourceBranch: string;
  targetBranch: string;
  diffHeadSha: string | null;
  detailedMergeStatus: string | null;
  conflicts: boolean;
  createdAt: string;
  mergedAt: string | null;
  closedAt: string | null;
  commitCount?: number | null;
  diffStatsSummary?: { additions?: number | null; deletions?: number | null; fileCount?: number | null } | null;
  /** Asked for only in a project a hands-off label rule names. */
  labels?: { nodes?: Array<{ title?: string | null } | null> | null } | null;
  userPermissions?: { canMerge?: boolean | null } | null;
  headPipeline: {
    status: string; sha: string | null; ref: string | null; path: string | null;
    project: { id: string } | null;
  } | null;
};

type GitLabPollGraphql = {
  data?: { project?: { mergeRequests?: {
    nodes?: Array<GitLabPollNode | null>;
    pageInfo?: { hasNextPage?: boolean; endCursor?: string | null };
  } | null } | null };
  errors?: Array<{ message?: string; path?: Array<string | number>; extensions?: { code?: string } }>;
};

/** Labels one poll reads per MR; GitLab charges the connection by this. */
export const GITLAB_POLL_LABELS_FIRST = 20;
/**
 * MRs per page when the poll reads labels. Each MR's label connection costs
 * up to GITLAB_POLL_LABELS_FIRST more points, so a full eight-MR page would
 * exceed the default budget and spend a request on the refusal first.
 */
export const GITLAB_POLL_LABELED_PAGE = 4;

export function pollQuery(
  project: string,
  refs: readonly GitLabRef[],
  first: number,
  after: string | null,
  withLabels = false,
): string {
  // GitLab 19.4 charges an IID-filtered connection by first as well as field
  // cost. The eight-node cap leaves room in its default complexity budget.
  // Measured on gitlab.com: 67 of 250 points with the diff stats (58 without),
  // 66 for a labeled four-node page.
  const iids = JSON.stringify(refs.map((ref) => String(ref.number)));
  return `query PwrAgentMergeRequestStatus {
    project(fullPath: ${JSON.stringify(project)}) {
      mergeRequests(iids: ${iids}, first: ${first}, after: ${JSON.stringify(after)}) {
        pageInfo { hasNextPage endCursor }
        nodes {
          iid webUrl state title draft sourceBranch targetBranch diffHeadSha
          detailedMergeStatus conflicts createdAt mergedAt closedAt commitCount
          diffStatsSummary { additions deletions fileCount }${withLabels
            ? `\n          labels(first: ${GITLAB_POLL_LABELS_FIRST}) { nodes { title } }`
            : ""}
          userPermissions { canMerge }
          headPipeline { status sha ref path project { id } }
        }
      }
    }
  }`;
}

function toPolledMr(node: GitLabPollNode, ref: GitLabRef): GitLabMrPayload | undefined {
  const identity = parseGitLabMrUrl(node.webUrl);
  if (!identity || identity.host !== ref.host || identity.owner !== ref.owner
    || identity.repo !== ref.repo || identity.number !== ref.number) return undefined;
  const pipeline = node.headPipeline;
  // GraphQL can hide a pipeline based on source-head or pipeline-project
  // permissions. Read the REST detail when it cannot prove the observation.
  if (!node.diffHeadSha || !node.detailedMergeStatus || !pipeline?.sha || !pipeline.status
    || typeof node.state !== "string" || typeof node.draft !== "boolean" || typeof node.conflicts !== "boolean") return undefined;
  const state = node.state.toLowerCase();
  const mergeStatus = node.detailedMergeStatus.toLowerCase();
  // The REST detail serializer asks GitLab to recheck an unchecked MR.
  if (state === "opened" && mergeStatus === "unchecked") return undefined;
  const projectId = /^gid:\/\/gitlab\/Project\/(\d+)$/.exec(pipeline.project?.id ?? "")?.[1];
  if (pipeline.sha !== node.diffHeadSha && (!pipeline.ref || !projectId)) return undefined;
  let pipelineUrl: string | undefined;
  if (pipeline.path) {
    const url = new URL(pipeline.path, node.webUrl);
    if (url.protocol === "https:" && url.host === ref.host && !url.username && !url.password) pipelineUrl = url.href;
  }
  const status = pipeline.status.toLowerCase();
  if ((status === "failed" || status === "canceled") && !pipelineUrl) return undefined;
  return {
    iid: ref.number, web_url: node.webUrl, state, title: node.title,
    draft: node.draft, source_branch: node.sourceBranch, target_branch: node.targetBranch,
    sha: node.diffHeadSha, detailed_merge_status: mergeStatus,
    has_conflicts: node.conflicts, created_at: node.createdAt,
    merged_at: node.mergedAt ?? undefined, closed_at: node.closedAt ?? undefined,
    ...(node.labels ? {
      labels: (node.labels.nodes ?? []).flatMap((label) => typeof label?.title === "string" ? [label.title] : []),
    } : {}),
    ...(typeof node.userPermissions?.canMerge === "boolean"
      ? { user: { can_merge: node.userPermissions.canMerge } }
      : {}),
    head_pipeline: {
      sha: pipeline.sha, status, ref: pipeline.ref ?? undefined,
      web_url: pipelineUrl, project_id: projectId ? Number(projectId) : undefined,
    },
    diff_stats: readGitLabDiffStats(node) ?? null,
  };
}

export function parseGitLabMr(payload: GitLabMrPayload, pipelineSourceHeadSha?: string): PrSummary {
  const ref = parseGitLabMrUrl(payload.web_url);
  if (!ref || ref.number !== payload.iid) throw new Error("GitLab returned an invalid merge request identity.");
  const pipeline = payload.head_pipeline;
  // Synthetic merge/train commits differ from the source head. Their verified
  // source parent is supplied by fetchByRef; an unrelated old head stays unknown.
  const status = pipeline?.sha && payload.sha && pipeline.sha !== payload.sha
    && pipelineSourceHeadSha !== payload.sha ? undefined : pipeline?.status;
  const running = ["created", "waiting_for_resource", "preparing", "pending", "running", "scheduled"].includes(status ?? "");
  // A skipped pipeline (`[skip ci]`) is final but tested nothing. It passes so
  // a watch can end, and says so, matching a skipped-only GitHub head.
  const skipped = status === "skipped";
  const checkState = status === "success" || skipped ? "passing"
    : status === "failed" || status === "canceled" ? "failing"
    : running ? "pending" : "unknown";
  const lifecycleState = payload.state === "merged" ? "merged"
    : payload.state === "closed" ? "closed" : "open";
  const merge = payload.detailed_merge_status;
  const timestamp = (value?: string): number | undefined => {
    const parsed = value ? Date.parse(value) : NaN;
    return Number.isFinite(parsed) ? parsed : undefined;
  };
  return {
    provider: ref.host,
    org: ref.owner,
    repo: ref.repo,
    number: ref.number,
    url: payload.web_url,
    title: payload.title,
    headRefName: payload.source_branch,
    baseRefName: payload.target_branch,
    headSha: payload.sha,
    state: checkState,
    checkState,
    checksStillRunning: running,
    ...(skipped ? { checksAllSkipped: true as const } : {}),
    lifecycleState,
    reviewState: payload.draft ? "draft" : "ready_for_review",
    mergeState: payload.has_conflicts || merge === "conflict" ? "conflicting"
      : merge === "mergeable" ? "mergeable" : "unknown",
    ...(typeof payload.user?.can_merge === "boolean" ? { viewerCanMerge: payload.user.can_merge } : {}),
    failedCheckUrl: checkState === "failing" ? pipeline?.web_url : undefined,
    createdAt: timestamp(payload.created_at),
    mergedAt: lifecycleState === "merged" ? timestamp(payload.merged_at) : undefined,
    closedAt: lifecycleState === "closed" ? timestamp(payload.closed_at) : undefined,
    // Only where a label rule names the project, as for GitHub: absent
    // labels mean not read, never "no labels".
    ...(Array.isArray(payload.labels) && readsHandsOffLabels(ref.owner, ref.repo)
      ? { labels: payload.labels.map((label) => label.trim()).filter(Boolean).sort() }
      : {}),
  };
}

export type GitLabPrFetcherOptions = {
  discover?: () => Promise<DesktopGlabDiscoverySnapshot>;
  run?: (command: string, args: string[]) => Promise<string>;
  resolveRepos?: typeof resolveGitLabReposForDirectory;
  isEnabled?: () => boolean;
  tryTakeRequestToken?: (host?: string) => boolean;
  getObservationTimestamp?: () => number;
  /** Attachment uploads only; every other request goes through glab. */
  fetch?: typeof fetch;
};

export type GitLabWriteMethod = "POST" | "PUT" | "DELETE";

/**
 * Credentials remain owned by glab, with one exception: GitLab uploads are
 * multipart, which `glab api` cannot send, so `uploadProjectFile` reads the
 * host's token for that one request. Never include raw subprocess output in
 * errors.
 */
export class GitLabPrFetcher {
  private readonly failures = new Map<string, string>();

  getLastError(host: string): string | undefined {
    return this.failures.get(host);
  }

  private discovery?: { at: number; pending: Promise<DesktopGlabDiscoverySnapshot> };
  private readonly statuses = new Map<string, { at: number; pending: Promise<GlabStatus> }>();
  private readonly requests = new Map<string, Promise<{ value: unknown; startedAt: number }>>();
  private readonly readSlotsByHost = new Map<string, ForgeRequestSlots>();
  private readonly writeSlotsByHost = new Map<string, ForgeRequestSlots>();
  private deferredObservations = new Map<string, GitLabObservation>();
  private readonly retryAt = new Map<string, number>();
  private readonly graphqlUnavailableUntil = new Map<string, number>();
  private requestSequence = 0;
  private readonly tokens = new Map<string, { at: number; token: string }>();
  private readonly projectMergeSettings = new Map<string, Promise<GitLabProjectMergeSettings | undefined>>();
  private readonly projectMergeSettingsRetryAt = new Map<string, number>();
  /** Keyed by MR and head: stats change only with a new head. */
  private readonly diffStats = new Map<string, GitLabDiffStats | { retryAt: number }>();
  private readonly options: GitLabPrFetcherOptions;

  constructor(options: GitLabPrFetcherOptions = {}) {
    this.options = options;
  }

  /** The injected resolver, so callers outside this class share the seam. */
  get resolveRepos(): typeof resolveGitLabReposForDirectory {
    return this.options.resolveRepos ?? resolveGitLabReposForDirectory;
  }

  invalidate(): void {
    this.discovery = undefined;
    this.statuses.clear();
    // A re-check follows a sign-in change; never upload with the previous account's token.
    this.tokens.clear();
    this.graphqlUnavailableUntil.clear();
    this.diffStats.clear();
    this.deferredObservations = new Map();
    this.projectMergeSettings.clear();
    this.projectMergeSettingsRetryAt.clear();
  }

  private discover(): Promise<DesktopGlabDiscoverySnapshot> {
    if (!this.discovery || Date.now() - this.discovery.at > 60_000) {
      const pending = this.options.discover?.() ?? discoverGlabCommands({
        configuredCommand: getDesktopSettingsService().resolveGlabCommandPreference(),
      });
      this.discovery = { at: Date.now(), pending };
    }
    return this.discovery.pending;
  }

  async isAvailable(): Promise<boolean> {
    return Boolean((await this.discover()).selectedCommand);
  }

  /**
   * First-party merge request, note and issue changes. Endpoints are built by
   * the forge tool client, never taken from agent arguments. The JSON body
   * travels in a private temp file, so it never appears in process arguments.
   * Writes are not coalesced: two identical requests are two changes.
   */
  async writeApi<T>(host: string, endpoint: string, method: GitLabWriteMethod, body: unknown, signal?: AbortSignal): Promise<T> {
    signal?.throwIfAborted();
    if (!/^[a-z0-9][a-z0-9.-]*(?::[0-9]+)?$/i.test(host) || host === "github.com") throw new Error("Invalid GitLab hostname.");
    this.assertEnabled(host);
    this.assertCooldownElapsed(host);
    const command = (await this.discover()).selectedCommand;
    if (!command) throw new Error("GitLab CLI is unavailable. Install glab or select its path in Settings → Git.");
    return await this.slotsFor(this.writeSlotsByHost, host).run(signal, () => this.runWrite<T>(command, host, endpoint, method, body, signal));
  }

  private async runWrite<T>(command: string, host: string, endpoint: string, method: GitLabWriteMethod, body: unknown, signal?: AbortSignal): Promise<T> {
    this.assertEnabled(host);
    this.assertCooldownElapsed(host);
    let dir: string | undefined;
    try {
      dir = await fs.mkdtemp(path.join(os.tmpdir(), "pwragent-glab-"));
      const file = path.join(dir, "body.json");
      await fs.writeFile(file, JSON.stringify(body ?? {}), { encoding: "utf8", mode: 0o600 });
      signal?.throwIfAborted();
      this.assertEnabled(host);
      this.assertCooldownElapsed(host);
      if (this.options.tryTakeRequestToken?.(host) === false) throw new GitLabBudgetDeferred();
      const args = ["api", "--hostname", host, "--method", method, "--include", "--header", "Content-Type: application/json", "--input", file, endpoint];
      let stdout = "";
      let answered = true;
      try {
        stdout = this.options.run
          ? await this.options.run(command, args)
          : (await execFileAsync(command, args, {
            env: { ...buildPwrAgentChildProcessEnv(process.env), GLAB_CHECK_UPDATE: "0", GLAB_SEND_SURVEY: "0", GIT_TERMINAL_PROMPT: "0" },
            signal, timeout: 30_000, maxBuffer: FORGE_JSON_MAX_BYTES + 64 * 1024, encoding: "utf8",
          })).stdout;
      } catch (error) {
        // glab exits nonzero on an HTTP error but still prints the response.
        stdout = error && typeof error === "object" && "stdout" in error && typeof error.stdout === "string" ? error.stdout : "";
        answered = /^HTTP\//i.test(stdout);
      }
      // Raw CLI output can carry credentials, so a failure without a response is reported without it.
      if (!answered) throw new Error(`GitLab request failed on ${host}. Check glab login, api permission, project access, and connectivity.`);
      const status = stdout.match(/^HTTP\/[\d.]+ (\d{3})[^\r\n]*\r?\n/i);
      const boundary = stdout.match(/\r?\n\r?\n/);
      const responseBody = boundary ? stdout.slice(boundary.index! + boundary[0].length) : stdout;
      const code = status ? Number(status[1]) : 200;
      if (code >= 400) {
        const header = boundary ? stdout.slice(0, boundary.index) : stdout;
        const retryAt = gitLabRetryDeadline(code, header);
        this.recordCooldown(host, retryAt);
        throw new GitLabReadError(code, retryAt, readGitLabErrorReason(responseBody));
      }
      return (responseBody.trim() ? JSON.parse(responseBody) : null) as T;
    } finally {
      if (dir) await fs.rm(dir, { recursive: true, force: true });
    }
  }

  /** The host's token, for the multipart upload glab cannot send. Cached briefly, never logged. */
  private async readToken(host: string): Promise<string | undefined> {
    const cached = this.tokens.get(host);
    if (cached && Date.now() - cached.at < 5 * 60_000) return cached.token;
    const command = (await this.discover()).selectedCommand;
    if (!command) return undefined;
    const run = async (args: string[]): Promise<string> => {
      if (this.options.run) {
        try { return await this.options.run(command, args); } catch { return ""; }
      }
      try {
        const output = await execFileAsync(command, args, { env: { ...buildPwrAgentChildProcessEnv(process.env), GLAB_CHECK_UPDATE: "0", GLAB_SEND_SURVEY: "0" }, timeout: 10_000, encoding: "utf8" });
        return `${output.stdout}\n${output.stderr}`;
      } catch (error) {
        return error && typeof error === "object" && "stderr" in error && typeof error.stderr === "string" ? error.stderr : "";
      }
    };
    let token: string | undefined = (await run(["config", "get", "token", "--host", host])).trim().split(/\s+/)[0];
    if (!token) token = (await run(["auth", "status", "--hostname", host, "--show-token"])).match(/Token:\s*(\S+)/i)?.[1];
    if (!token || /[^\w.-]/.test(token)) return undefined;
    this.tokens.set(host, { at: Date.now(), token });
    return token;
  }

  /** Upload one file to a project's uploads, returning the Markdown link target GitLab assigns. */
  async uploadProjectFile(host: string, projectPath: string, file: { data: Uint8Array; name: string }, signal?: AbortSignal): Promise<{ url: string }> {
    signal?.throwIfAborted();
    if (!/^[a-z0-9][a-z0-9.-]*(?::[0-9]+)?$/i.test(host) || host === "github.com") throw new Error("Invalid GitLab hostname.");
    if (this.options.tryTakeRequestToken && !this.options.tryTakeRequestToken()) throw new Error("PR status refresh budget is temporarily exhausted.");
    const token = await this.readToken(host);
    if (!token) throw new GitLabReadError(401, undefined, `glab has no token for ${host} to upload attachments. Sign in with glab auth login.`);
    const form = new FormData();
    form.append("file", new Blob([new Uint8Array(file.data)]), file.name);
    const timeout = AbortSignal.timeout(120_000);
    const response = await (this.options.fetch ?? fetch)(`https://${host}/api/v4/projects/${encodeURIComponent(projectPath)}/uploads`, {
      method: "POST", body: form, redirect: "error",
      headers: { Authorization: `Bearer ${token}` },
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    });
    const text = (await response.text()).slice(0, 64 * 1024);
    if (!response.ok) throw new GitLabReadError(response.status, undefined, readGitLabErrorReason(text));
    const url = (JSON.parse(text) as { url?: unknown }).url;
    if (typeof url !== "string" || !url.startsWith("/")) throw new Error("GitLab did not return the uploaded file's link.");
    return { url };
  }

  /** Fixed, read-only endpoints constructed by first-party adapters, never agent-supplied URLs. */
  async readApi<T>(host: string, endpoint: string, signal?: AbortSignal, raw = false): Promise<T> {
    return this.api<T>(host, endpoint, { reportFailure: true, signal, raw, includeHeaders: true });
  }

  private async api<T>(host: string, endpoint: string, options: GitLabApiOptions = {}): Promise<T> {
    const { reportFailure, signal, raw, poll, query, onStarted, includeHeaders = Boolean(poll) } = options;
    signal?.throwIfAborted();
    if (!/^[a-z0-9][a-z0-9.-]*(?::[0-9]+)?$/i.test(host) || host === "github.com") {
      throw new Error("Invalid GitLab hostname.");
    }
    // Sign-in probes are still available in Settings with integration off.
    if (reportFailure) this.assertEnabled(host);
    const command = poll?.command ?? (await this.discover()).selectedCommand;
    if (!command) throw new Error("GitLab CLI is unavailable. Install glab or select its path in Settings → Git.");
    signal?.throwIfAborted();
    // Independently cancellable callers must not abort another caller's request.
    const route = `${command}\0${host}`;
    const key = JSON.stringify([route, endpoint, query, raw, includeHeaders, signal ? ++this.requestSequence : 0]);
    let pending = this.requests.get(key);
    if (!pending) {
      this.assertCooldownElapsed(host);
      pending = this.slotsFor(this.readSlotsByHost, host).run(signal, async () => {
        // A request ahead of this one may have set Retry-After.
        if (reportFailure) this.assertEnabled(host);
        this.assertCooldownElapsed(host);
        if (poll ? !poll.takeToken() : reportFailure && this.options.tryTakeRequestToken?.(host) === false) {
          throw new GitLabBudgetDeferred();
        }
        const startedAt = this.options.getObservationTimestamp?.() ?? Date.now();
        const value = await this.runRead(command, host, endpoint, { ...options, includeHeaders });
        return { value, startedAt };
      }).finally(() => { this.requests.delete(key); });
      this.requests.set(key, pending);
    }
    const { value, startedAt } = await pending;
    onStarted?.(startedAt);
    return value as T;
  }

  private slotsFor(map: Map<string, ForgeRequestSlots>, host: string): ForgeRequestSlots {
    const key = host.toLowerCase();
    let slots = map.get(key);
    if (!slots) {
      slots = new ForgeRequestSlots(API_CONCURRENCY);
      map.set(key, slots);
    }
    return slots;
  }

  private assertEnabled(host?: string): void {
    if (this.options.isEnabled?.() === false) {
      throw new ForgeReadError("provider_disabled", "GitLab is disabled in Settings → Git.");
    }
    if (host && !getForgeHostRegistry().isHostEnabled("gitlab", host)) {
      throw new ForgeReadError("provider_disabled", `GitLab host ${host} is disabled in Settings → Git.`);
    }
  }

  private assertCooldownElapsed(host: string): void {
    const key = host.toLowerCase();
    const retryAt = this.retryAt.get(key);
    if (retryAt === undefined) return;
    if (retryAt > Date.now()) throw new GitLabReadError(429, retryAt);
    this.retryAt.delete(key);
  }

  private recordCooldown(host: string, retryAt: number | undefined): void {
    if (retryAt === undefined) return;
    const key = host.toLowerCase();
    this.retryAt.set(key, Math.max(this.retryAt.get(key) ?? 0, retryAt));
  }

  private async runRead(command: string, host: string, endpoint: string, options: GitLabApiOptions): Promise<unknown> {
    const { reportFailure, signal, raw, query, includeHeaders, quiet } = options;
    try {
      const args = ["api", "--hostname", host, "--method", query ? "POST" : "GET",
        ...(includeHeaders ? ["--include"] : []), ...(query ? ["--raw-field", `query=${query}`] : []), endpoint];
      const maxBytes = raw ? FORGE_LOG_MAX_BYTES : FORGE_JSON_MAX_BYTES;
      const stdout = this.options.run
        ? await this.options.run(command, args)
        : (await execFileAsync(command, args, {
          env: { ...buildPwrAgentChildProcessEnv(process.env), GLAB_CHECK_UPDATE: "0", GLAB_SEND_SURVEY: "0", GIT_TERMINAL_PROMPT: "0" },
          signal,
          timeout: 15_000,
          maxBuffer: maxBytes + (includeHeaders ? 64 * 1024 : 0),
          encoding: "utf8",
        })).stdout;
      const body = includeHeaders ? readApiBody(stdout) : stdout;
      if (Buffer.byteLength(body, "utf8") > maxBytes) throw new GitLabReadError(413);
      return raw ? body : JSON.parse(body);
    } catch (error) {
      if (error && typeof error === "object" && "code" in error && error.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") throw new GitLabReadError(413);
      let failure = error;
      if (includeHeaders && error && typeof error === "object" && "stdout" in error && typeof error.stdout === "string") {
        try {
          const body = readApiBody(error.stdout);
          // Some glab versions exit nonzero for GraphQL errors in a 2xx
          // response. Its data and structured errors are still usable.
          if (query && /^HTTP\/[\d.]+ 2\d\d\b/i.test(error.stdout)) return JSON.parse(body);
        } catch (httpError) {
          failure = httpError;
        }
      }
      if (includeHeaders && failure instanceof GitLabReadError) {
        this.recordCooldown(host, failure.retryAt);
        throw failure;
      }
      const message = `GitLab request failed on ${host}. Check glab login, read_api permission, project access, and connectivity.`;
      if (reportFailure && !quiet) this.failures.set(host, message);
      throw new Error(message);
    }
  }

  async getAuthStatus(host = "gitlab.com", recheck = false): Promise<GlabStatus> {
    host = host.trim().toLowerCase();
    if (recheck) this.invalidate();
    const cached = this.statuses.get(host);
    if (cached && Date.now() - cached.at < 5 * 60_000) return await cached.pending;
    const pending = this.probeAuth(host).catch((error: unknown) => {
      if (this.statuses.get(host)?.pending === pending) this.statuses.delete(host);
      if (providerRetryAt(error) !== undefined) {
        throw new Error("GitLab is rate-limiting requests. Try checking sign-in again after the cooldown.", { cause: error });
      }
      throw error;
    });
    this.statuses.set(host, { at: Date.now(), pending });
    return await pending;
  }

  private async probeAuth(host: string): Promise<GlabStatus> {
    const discovery = await this.discover();
    const selected = discovery.candidates.find((candidate) => candidate.selected);
    const status: GlabStatus = {
      host, discovery, command: discovery.selectedCommand, version: selected?.version,
      installed: Boolean(discovery.selectedCommand), loggedIn: false, scopes: [], hasRepoScope: false,
      permissionState: "unknown",
    };
    if (!status.installed) return { ...status, reason: "Install glab or select an executable below." };
    try {
      const user = await this.api<{ username?: string }>(host, "user", { includeHeaders: true });
      if (!user.username) throw new Error("No user returned");
      status.loggedIn = true;
      status.account = user.username;
    } catch (error) {
      if (providerRetryAt(error) !== undefined) throw error;
      // The pane's sign-in field carries the command; this says only what
      // that field cannot — that being signed in already does not rule out a
      // connectivity problem reaching this host.
      return { ...status, reason: `Could not verify login to ${host}. If you are already signed in, check connectivity to that host.` };
    }
    try {
      const token = await this.api<{ scopes?: string[] }>(host, "personal_access_tokens/self", { includeHeaders: true });
      status.scopes = token.scopes?.filter((scope) => typeof scope === "string") ?? [];
    } catch (error) {
      if (providerRetryAt(error) !== undefined) throw error;
      // OAuth and older GitLab versions do not expose PAT introspection.
    }
    if (status.scopes.length > 0) {
      status.hasRepoScope = status.scopes.some((scope) => scope === "api" || scope === "read_api");
      status.permissionState = status.hasRepoScope ? "sufficient" : "insufficient";
    } else {
      try {
        await this.api(host, "merge_requests?scope=assigned_to_me&per_page=1", { includeHeaders: true });
        status.hasRepoScope = true;
        status.permissionState = "sufficient";
      } catch (error) {
        if (providerRetryAt(error) !== undefined) throw error;
        status.permissionState = "unknown";
      }
    }
    // A connected state carries no reason line: the per-project caveats
    // ("still requires membership or visibility") are only actionable on the
    // merge request that hits them, not in a resting settings pane.
    status.reason = status.hasRepoScope
      ? undefined
      : status.permissionState === "insufficient"
        ? "Merge request status requires read_api or api scope. Update the glab credential and re-check."
        : "Signed in, but merge request read permission could not be verified. Check read_api scope and project access.";
    return status;
  }

  /**
   * Project-level merge settings (`merge_trains_enabled`, `squash_option`).
   * Read once per project and kept for the life of the process; the status
   * poll and the merge tool share the answer. Every MR of a project shares one
   * read, including reads that start together. When it cannot run (the budget
   * is spent, or GitLab fails) the answer is unknown and the project is not
   * asked again for `MERGE_TRAIN_RETRY_MS`. A status poll never pays for it
   * per MR.
   */
  private async readProjectMergeSettings(
    host: string,
    project: string,
    poll?: GitLabPollRoute,
    signal?: AbortSignal,
  ): Promise<GitLabProjectMergeSettings | undefined> {
    signal?.throwIfAborted();
    const command = poll?.command ?? (await awaitWithSignal(this.discover(), signal)).selectedCommand;
    if (!command) return undefined;
    const key = JSON.stringify([command, host.toLowerCase(), project.toLowerCase()]);
    const retryAt = this.projectMergeSettingsRetryAt.get(key);
    if (retryAt !== undefined && Date.now() < retryAt) return undefined;
    let read = this.projectMergeSettings.get(key);
    if (!read) {
      read = this.api<{ merge_trains_enabled?: boolean; squash_option?: unknown }>(
        host, `projects/${encodeURIComponent(project)}`, { reportFailure: true, includeHeaders: true, poll },
      ).then((payload): GitLabProjectMergeSettings => {
        const allowedMergeMethods = readGitLabAllowedMergeMethods(payload?.squash_option);
        return {
          mergeTrainsEnabled: payload?.merge_trains_enabled === true,
          ...(allowedMergeMethods ? { allowedMergeMethods } : {}),
        };
      }, (error: unknown) => {
        const deferred = gitLabAdmissionDeferred(error)
          || (error instanceof GitLabReadError && error.retryAt !== undefined);
        if (this.projectMergeSettings.get(key) === read) {
          this.projectMergeSettings.delete(key);
          if (!deferred) this.projectMergeSettingsRetryAt.set(key, Date.now() + MERGE_TRAIN_RETRY_MS);
        }
        if (deferred) throw error;
        return undefined;
      });
      // Prevent unhandledRejection if the initiating caller aborts before a deferred error settles.
      void read.catch(() => {});
      this.projectMergeSettings.set(key, read);
    }
    try {
      return await awaitWithSignal(read, signal);
    } catch (error) {
      if (poll || signal?.aborted) throw error;
      return undefined;
    }
  }

  /** Whether the project merges through merge trains (GitLab Premium). */
  async mergeTrainsEnabled(
    host: string,
    project: string,
    poll?: GitLabPollRoute,
    signal?: AbortSignal,
  ): Promise<boolean | undefined> {
    return (await this.readProjectMergeSettings(host, project, poll, signal))?.mergeTrainsEnabled;
  }

  /**
   * Merge one GitLab merge request from an explicit operator click (a PR card
   * or to-do merge card). Supports merge trains (enqueuing or enabling
   * auto-merge on the train) and direct merge/squash.
   */
  async mergeMergeRequest(params: {
    pullRequest: string;
    method: ThreadTodoMergeMethod;
    thread?: ThreadPullRequestMergeTarget;
    assertCanMerge?: (url: string) => void;
    checkStackOrder?: boolean;
    expectedHeadSha?: string;
    commitTitle?: string;
    commitMessage?: string;
    deadlineAt?: number;
  }): Promise<ThreadPullRequestMergeResult> {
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
    const ref = parseGitLabMrMergeUrl(params.pullRequest);
    if (!ref) throw new Error("Could not identify the GitLab merge request before merging.");
    const canonicalUrl = `https://${ref.host}/${ref.owner}/${ref.repo}/-/merge_requests/${ref.number}`;
    params.assertCanMerge?.(canonicalUrl);
    const run = async (): Promise<ThreadPullRequestMergeResult> => {
      assertWithinDeadline();
      const requestedProject = `${ref.owner}/${ref.repo}`;
      const requestedPrefix = `projects/${encodeURIComponent(requestedProject)}`;
      const label = `!${ref.number}`;
      const mr = await this.readApi<GitLabMrPayload & {
        target_project_id?: number;
        source_project_id?: number;
      }>(ref.host, `${requestedPrefix}/merge_requests/${ref.number}`, signal);
      assertWithinDeadline();
      // A renamed or transferred project redirects the GET; use its canonical
      // path for subsequent reads and POST/PUT writes, matching `observeMr`.
      let canonicalRef = ref;
      let mrUrl = canonicalUrl;
      if (typeof mr.web_url === "string" && mr.web_url.trim()) {
        const parsedMrUrl = parseGitLabMrUrl(mr.web_url);
        if (!parsedMrUrl || parsedMrUrl.host !== ref.host || parsedMrUrl.number !== ref.number) {
          throw new Error("GitLab returned a different merge request identity.");
        }
        canonicalRef = parsedMrUrl;
        mrUrl = mr.web_url;
      }
      const project = `${canonicalRef.owner}/${canonicalRef.repo}`;
      const prefix = `projects/${encodeURIComponent(project)}`;
      if (mr.state === "merged") {
        return { summary: `Merge request ${label} was already merged`, mergedUrl: mrUrl, alreadyMerged: true };
      }
      if (mr.state !== "opened") {
        throw new Error(`Merge request ${label} is not open.`);
      }
      if (mr.user?.can_merge === false) {
        throw new Error(`You do not have permission to merge ${label}.`);
      }
      if (params.checkStackOrder) {
        const base = mr.target_branch?.trim();
        if (!base) throw new ForgeReadError("unavailable", `Could not confirm the base of merge request ${label}.`);
        await assertStackMergeAllowed({
          repository: { provider: "gitlab", host: canonicalRef.host, owner: canonicalRef.owner, repo: canonicalRef.repo },
          catalogs: [],
          candidate: { number: canonicalRef.number, base },
          readMerged: async () => false,
          findParent: async (branch) => {
            const query = new URLSearchParams({
              source_branch: branch, state: "all", order_by: "updated_at", sort: "desc", per_page: "100",
            });
            const rows = await this.readApi<Array<GitLabMrPayload & { source_project_id?: number }>>(
              canonicalRef.host, `${prefix}/merge_requests?${query}`, signal,
            );
            const childCreated = Date.parse(mr.created_at ?? "");
            const parent = Array.isArray(rows)
              ? rows.find((row) => (row.state === "opened"
                || (row.state === "merged" && Date.parse(row.merged_at ?? "") >= childCreated))
                && row.source_branch === branch
                && row.source_project_id !== undefined
                && row.source_project_id === mr.target_project_id)
              : undefined;
            return parent?.iid;
          },
        });
        assertWithinDeadline();
      }
      params.assertCanMerge?.(mrUrl);
      const sha = mr.sha?.trim() || undefined;
      const expectedHead = params.expectedHeadSha?.trim();
      if (expectedHead && sha && sha.toLowerCase() !== expectedHead.toLowerCase()) {
        throw new ForgeReadError(
          "head_changed",
          `Merge request ${label} head moved from ${expectedHead.slice(0, 7)} to ${sha.slice(0, 7)} before merge.`,
        );
      }
      const matchSha = expectedHead || sha;
      const customCommitMessage = params.commitTitle || params.commitMessage
        ? [params.commitTitle, params.commitMessage].filter(Boolean).join("\n\n")
        : undefined;
      if (await this.mergeTrainsEnabled(canonicalRef.host, project, undefined, signal) === true) {
        assertWithinDeadline();
        const car = await this.readMergeTrainCar(canonicalRef.host, project, canonicalRef.number, undefined, signal);
        assertWithinDeadline();
        const current = gitlabMergeTrainStatus({
          lifecycle: "open",
          enabled: true,
          car: car ? { status: car.status ?? null, createdAt: car.created_at ?? null } : null,
        });
        if (isMergeQueueActive(current)) {
          return {
            queued: true,
            summary: `${label} is already on the merge train · ${describeMergeQueueState(current) ?? "queued"}`,
          };
        }
        const waitForPipeline = mr.head_pipeline?.status !== "success";
        await this.writeApi(canonicalRef.host, `${prefix}/merge_trains/merge_requests/${canonicalRef.number}`, "POST", {
          ...(matchSha ? { sha: matchSha } : {}),
          ...(waitForPipeline ? { auto_merge: true } : {}),
        }, signal);
        return {
          queued: true,
          summary: waitForPipeline
            ? `Auto-merge on for ${label}: GitLab adds it to the merge train when its pipeline passes`
            : `Added ${label} to the merge train`,
        };
      }
      assertWithinDeadline();
      if (params.method === "rebase") {
        throw new Error("GitLab merges with the project's merge method. Use merge or squash.");
      }
      const result = await this.writeApi<{ state?: string; web_url?: string }>(
        canonicalRef.host,
        `${prefix}/merge_requests/${canonicalRef.number}/merge`,
        "PUT",
        {
          ...(matchSha ? { sha: matchSha } : {}),
          squash: params.method === "squash",
          ...(customCommitMessage
            ? (params.method === "squash"
                ? { squash_commit_message: customCommitMessage }
                : { merge_commit_message: customCommitMessage })
            : {}),
        },
        signal,
      );
      const parsedResultUrl = typeof result?.web_url === "string" ? parseGitLabMrUrl(result.web_url) : undefined;
      const mergedUrl = parsedResultUrl && parsedResultUrl.host === canonicalRef.host
        && parsedResultUrl.number === canonicalRef.number
        ? result.web_url! : mrUrl;
      if (result?.state === "merged") {
        return {
          mergedUrl,
          summary: `${params.method === "squash" ? "Squash-merged" : "Merged"} ${label}`,
        };
      }
      return { queued: true, summary: `GitLab accepted the merge of ${label}` };
    };
    try {
      return params.thread && observeGitLabThreadMerge
        ? await observeGitLabThreadMerge(params.thread, canonicalUrl, run)
        : await run();
    } catch (error) {
      assertWithinDeadline();
      throw error;
    }
  }

  /**
   * The MR's merge train car. GitLab answers 404 for an MR that is not on a
   * train, which reads as no car. Any other failure fails the status read, so
   * the poller keeps what it last saw rather than flipping a queued MR to
   * unqueued for a round.
   */
  async readMergeTrainCar(
    host: string,
    project: string,
    iid: number,
    poll?: GitLabPollRoute,
    signal?: AbortSignal,
  ): Promise<{
    status?: string; created_at?: string; updated_at?: string; pipeline?: { status?: string } | null;
  } | undefined> {
    try {
      return await this.api(
        host,
        `projects/${encodeURIComponent(project)}/merge_trains/merge_requests/${iid}`,
        { reportFailure: true, includeHeaders: true, poll, signal },
      );
    } catch (error) {
      if (error instanceof GitLabReadError && error.status === 404) return undefined;
      throw error;
    }
  }

  private async readMergeTrain(
    ref: GitLabRef,
    pr: PrSummary,
    settings: GitLabProjectMergeSettings | undefined,
    poll?: GitLabPollRoute,
  ): Promise<PrSummary["mergeQueue"]> {
    if (settings?.mergeTrainsEnabled !== true) return undefined;
    const project = `${ref.owner}/${ref.repo}`;
    // A merged or closed MR is not polled again, and its train is over.
    const car = pr.lifecycleState === "open" ? await this.readMergeTrainCar(ref.host, project, ref.number, poll) : undefined;
    return gitlabMergeTrainStatus({
      lifecycle: pr.lifecycleState ?? "open",
      enabled: true,
      car: car ? {
        status: car.status ?? null,
        createdAt: car.created_at ?? null,
        updatedAt: car.updated_at ?? null,
        pipelineStatus: car.pipeline?.status ?? null,
      } : null,
    });
  }

  /** The scheduler supplies at most one target project's worth of IIDs. */
  async pollProject(refs: readonly GitLabRef[], request: GitLabPollRequest): Promise<PrSummary[]> {
    const first = refs[0];
    if (!first) return [];
    const { host, owner, repo } = first;
    if (refs.length > FORGE_PRODUCTS.gitlab.pollBatchSize
      || refs.some((ref) => ref.host !== host || ref.owner !== owner || ref.repo !== repo)) {
      throw new Error("GitLab status batch must belong to a single target project.");
    }
    const command = (await this.discover()).selectedCommand;
    if (!command) return [];
    let started = false;
    const poll: GitLabPollRoute = {
      command,
      takeToken: () => {
        if (started) return this.options.tryTakeRequestToken?.() ?? true;
        started = request.takeFirstRequestToken();
        return started;
      },
    };
    const deferredObservations = this.deferredObservations;
    const pending = new Map(refs.map((ref) => [ref.number, ref]));
    const results: PrSummary[] = [];
    const observationKey = (iid: number) => JSON.stringify([command, host, owner, repo, iid]);
    const deferFor = (iid: number, error: unknown) => {
      const retryAt = providerRetryAt(error);
      if (retryAt !== undefined) request.defer(iid, retryAt);
      else if (gitLabAdmissionDeferred(error)) request.defer(iid);
    };
    const accept = async (ref: GitLabRef, read: () => Promise<GitLabObservation>) => {
      pending.delete(ref.number);
      let observation: GitLabObservation | undefined;
      try {
        observation = await read();
        const pr = await this.observeMr(ref, observation, poll);
        results.push(pr);
        request.recordObservation?.(pr, observation.fetchedAt);
      } catch (error) {
        if (observation && gitLabAdmissionDeferred(error)) {
          // Carry only the fields used for status. Keep the original read time
          // and any completed source-parent check across short budget stalls.
          if (deferredObservations.size >= MAX_DEFERRED_OBSERVATIONS) {
            const oldest = deferredObservations.keys().next();
            if (!oldest.done) deferredObservations.delete(oldest.value);
          }
          deferredObservations.set(observationKey(ref.number), {
            ...observation, payload: compactMrPayload(observation.payload),
            expiresAt: observation.expiresAt ?? Date.now() + DEFERRED_OBSERVATION_TTL_MS,
          });
        }
        deferFor(ref.number, error);
        // Failed observations leave the registry's previous value in place.
      }
    };
    for (const ref of pending.values()) {
      const key = observationKey(ref.number);
      const previous = deferredObservations.get(key);
      if (!previous) continue;
      deferredObservations.delete(key);
      if (previous.expiresAt! > Date.now()) await accept(ref, async () => previous);
    }
    try {
      if (pending.size > 1) {
        for await (const page of this.pollGraphqlPages(host, `${owner}/${repo}`, [...pending.values()], poll)) {
          for (const [index, node] of (page.nodes ?? []).entries()) {
            if (!node || page.errors?.some((error) => error.path?.[3] === index)) continue;
            const ref = pending.get(Number(node.iid));
            if (!ref) continue;
            let payload: GitLabMrPayload | undefined;
            try { payload = toPolledMr(node, ref); } catch { continue; }
            if (payload) await accept(ref, async () => ({ payload, fetchedAt: page.fetchedAt }));
            // The REST detail read below still reuses the stats this page paid for.
            else this.rememberPolledDiffStats(node, ref);
          }
          if (pending.size === 0) break;
        }
      }
      // Older schemas, missing nodes, and moved projects use the same detail
      // endpoint as a manual refresh. The REST list omits head_pipeline and
      // includes full descriptions, so it cannot replace these reads.
      for (const ref of pending.values()) await accept(ref, () => this.readMrObservation(ref, poll));
    } catch (error) {
      for (const iid of pending.keys()) deferFor(iid, error);
    }
    return results;
  }

  private async *pollGraphqlPages(host: string, project: string, refs: readonly GitLabRef[], poll: GitLabPollRoute) {
    const route = `${poll.command}\0${host}`;
    if ((this.graphqlUnavailableUntil.get(route) ?? 0) > Date.now()) return;
    const withLabels = refs[0] ? readsHandsOffLabels(refs[0].owner, refs[0].repo) : false;
    let first = withLabels ? Math.min(refs.length, GITLAB_POLL_LABELED_PAGE) : refs.length;
    let after: string | null = null;
    const cursors = new Set<string>();
    while (cursors.size < refs.length) {
      let response: GitLabPollGraphql;
      let fetchedAt = 0;
      try {
        response = await this.api<GitLabPollGraphql>(host, "graphql", {
          reportFailure: true, poll, query: pollQuery(project, refs, first, after, withLabels),
          onStarted: (at) => { fetchedAt = at; },
        });
      } catch (error) {
        if (!(error instanceof GitLabReadError) || error.retryAt) throw error;
        if (error.status === 413 && first > 1) {
          first = Math.floor(first / 2);
          continue;
        }
        if ([403, 404, 405, 501].includes(error.status)) {
          this.graphqlUnavailableUntil.set(route, Date.now() + GRAPHQL_COMPATIBILITY_RETRY_MS);
          return;
        }
        if ([400, 413, 422].includes(error.status)) return;
        throw error;
      }
      const page = response.data?.project?.mergeRequests;
      if (!page) {
        if (response.errors?.some((error) => /complexity/i.test(error.message ?? "")) && first > 1) {
          first = Math.floor(first / 2);
          continue;
        }
        if (response.errors?.some((error) => ["undefinedField", "argumentNotAccepted"].includes(error.extensions?.code ?? ""))) {
          this.graphqlUnavailableUntil.set(route, Date.now() + GRAPHQL_COMPATIBILITY_RETRY_MS);
        }
        return;
      }
      yield { ...page, errors: response.errors, fetchedAt };
      const cursor = page.pageInfo?.endCursor;
      if (!page.pageInfo?.hasNextPage || !cursor || cursors.has(cursor)) return;
      cursors.add(cursor);
      after = cursor;
    }
  }

  async fetchByRef(ref: GitLabRef): Promise<PrSummary> {
    return await this.observeMr(ref, await this.readMrObservation(ref));
  }

  private async readMrObservation(ref: GitLabRef, poll?: GitLabPollRoute): Promise<GitLabObservation> {
    let fetchedAt = 0;
    const payload = await this.api<GitLabMrPayload>(ref.host,
      `projects/${encodeURIComponent(`${ref.owner}/${ref.repo}`)}/merge_requests/${ref.number}`,
      { reportFailure: true, includeHeaders: true, poll, onStarted: (at) => { fetchedAt = at; } });
    // Line counts come only from GraphQL; never trust a REST field by that name.
    if (payload && typeof payload === "object") delete payload.diff_stats;
    return { payload, fetchedAt };
  }

  private async observeMr(ref: GitLabRef, observation: GitLabObservation, poll?: GitLabPollRoute): Promise<PrSummary> {
    const { payload } = observation;
    const pipeline = payload.head_pipeline;
    if (observation.verifiedSourceHead === undefined && payload.sha && pipeline?.sha && pipeline.sha !== payload.sha
      && (pipeline.ref === `refs/merge-requests/${ref.number}/merge`
        || pipeline.ref === `refs/merge-requests/${ref.number}/train`)) {
      // GitLab's merged-results/train commit joins the source head to the
      // target (or preceding train entry). Verify that parent, not SHA equality.
      const project = pipeline.project_id ?? `${ref.owner}/${ref.repo}`;
      const commit = await this.api<{ id?: string; parent_ids?: string[] }>(ref.host,
        `projects/${encodeURIComponent(String(project))}/repository/commits/${encodeURIComponent(pipeline.sha)}`,
        { reportFailure: true, includeHeaders: true, poll });
      observation.verifiedSourceHead = commit.id === pipeline.sha && commit.parent_ids?.includes(payload.sha) ? payload.sha : null;
    }
    const pr = parseGitLabMr(payload, observation.verifiedSourceHead ?? undefined);
    // A renamed or transferred project's old path redirects to
    // projects/<id>, and glab follows it, so the MR comes back under the
    // project's current path. That path is the answer, not a mismatch: the
    // caller learns the rename from it. Only the host and MR number must hold.
    if (pr.provider !== ref.host || pr.number !== ref.number) {
      throw new Error("GitLab returned a different merge request identity.");
    }
    this.failures.delete(ref.host);
    const projectRef = { ...ref, owner: pr.org, repo: pr.repo };
    const settings = await this.readProjectMergeSettings(projectRef.host, `${projectRef.owner}/${projectRef.repo}`, poll);
    const mergeQueue = await this.readMergeTrain(projectRef, pr, settings, poll);
    // Last, so an optional read never spends budget a status read needed.
    const diffStats = await this.observeDiffStats(pr, payload, poll);
    return {
      ...pr,
      ...diffStats,
      ...(settings?.allowedMergeMethods ? { allowedMergeMethods: settings.allowedMergeMethods } : {}),
      ...(mergeQueue ? { mergeQueue } : {}),
    };
  }

  /**
   * GitLab's REST detail has no line counts. An observation the poll did not
   * supply reads them once per head, and every later observation of that
   * head, from either path, reuses them. Stats are optional: a read that
   * fails or is out of budget never fails or defers the status observation.
   */
  private async observeDiffStats(pr: PrSummary, payload: GitLabMrPayload, poll?: GitLabPollRoute): Promise<GitLabDiffStats> {
    const head = payload.sha;
    if (!head) return {};
    const project = `${pr.org}/${pr.repo}`;
    const key = diffStatsKey(pr.provider, project, pr.number, head);
    const known = this.diffStats.get(key);
    const cached = known && !("retryAt" in known) ? known : undefined;
    if (payload.diff_stats !== undefined) {
      // The poll asked. Null is a diff GitLab is still preparing.
      if (!payload.diff_stats) return cached ?? {};
      this.rememberDiffStats(key, payload.diff_stats);
      return payload.diff_stats;
    }
    if (cached) return cached;
    if (known && "retryAt" in known && known.retryAt > Date.now()) return {};
    let retryMs = DIFF_STATS_RETRY_MS;
    try {
      const command = poll?.command ?? (await this.discover()).selectedCommand;
      const route = `${command}\0${pr.provider}`;
      if (!command || (this.graphqlUnavailableUntil.get(route) ?? 0) > Date.now()) return {};
      const response = await this.api<GitLabDiffStatsGraphql>(
        pr.provider, "graphql", { reportFailure: true, quiet: true, includeHeaders: true, poll, query: diffStatsQuery(project, pr.number) });
      if (response?.errors?.some((error) => ["undefinedField", "argumentNotAccepted"].includes(error.extensions?.code ?? ""))) {
        // The poll asks for the same fields, so the host refuses both.
        this.graphqlUnavailableUntil.set(route, Date.now() + GRAPHQL_COMPATIBILITY_RETRY_MS);
        return {};
      }
      const node = response?.data?.project?.mergeRequest;
      // A head pushed after the status read belongs to the next observation.
      if (node && node.diffHeadSha === head) {
        const stats = readGitLabDiffStats(node);
        if (stats) {
          this.rememberDiffStats(key, stats);
          return stats;
        }
        // GitLab is still preparing this head's diff, as it is just after a push.
        retryMs = DIFF_STATS_PREPARING_RETRY_MS;
      }
    } catch (error) {
      if (gitLabAdmissionDeferred(error) || providerRetryAt(error) !== undefined) return {};
    }
    this.rememberDiffStats(key, { retryAt: Date.now() + retryMs });
    return {};
  }

  /** A node the poll could not vouch for still carries its head's stats. */
  private rememberPolledDiffStats(node: GitLabPollNode, ref: GitLabRef): void {
    const identity = parseGitLabMrUrl(node.webUrl);
    const stats = readGitLabDiffStats(node);
    if (!stats || !node.diffHeadSha || !identity || identity.host !== ref.host || identity.number !== ref.number) return;
    this.rememberDiffStats(diffStatsKey(identity.host, `${identity.owner}/${identity.repo}`, ref.number, node.diffHeadSha), stats);
  }

  private rememberDiffStats(key: string, value: GitLabDiffStats | { retryAt: number }): void {
    this.diffStats.delete(key);
    if (this.diffStats.size >= MAX_DIFF_STATS) {
      const oldest = this.diffStats.keys().next();
      if (!oldest.done) this.diffStats.delete(oldest.value);
    }
    this.diffStats.set(key, value);
  }

  /** One MR read for merge details when a merge or close watch fires. */
  async fetchTerminalPayload(ref: GitLabRef): Promise<GitLabTerminalPayload> {
    return await this.api<GitLabTerminalPayload>(ref.host,
      `projects/${encodeURIComponent(`${ref.owner}/${ref.repo}`)}/merge_requests/${ref.number}`, { reportFailure: true, includeHeaders: true });
  }

  async fetchForBranch(cwd: string, branch: string): Promise<PrSummary[]> {
    const repos = await this.resolveRepos(cwd);
    const prs: PrSummary[] = [];
    for (const repo of repos) {
      const prefix = `projects/${encodeURIComponent(`${repo.owner}/${repo.repo}`)}/merge_requests`;
      // Page the exact source branch; no global project/MR scan.
      for (let page = 1; page <= 10; page++) {
        const rows = await this.api<GitLabMrPayload[]>(repo.host,
          `${prefix}?scope=all&state=all&source_branch=${encodeURIComponent(branch)}&per_page=100&page=${page}`, { reportFailure: true });
        if (!Array.isArray(rows)) throw new Error("GitLab returned an invalid merge request list.");
        // The list endpoint omits head_pipeline, so each MR still needs its
        // own read. Submit them in batches at the transport's concurrency
        // bound so one branch scan does not fill the queue.
        for (let index = 0; index < rows.length; index += API_CONCURRENCY) {
          prs.push(...await Promise.all(
            rows.slice(index, index + API_CONCURRENCY)
              .map((row) => this.fetchByRef({ ...repo, number: row.iid })),
          ));
        }
        // Stop at the cap, but keep the pages already paid for: throwing here
        // discarded 1000 fetched MRs and made the whole provider look failed.
        if (rows.length < 100) break;
      }
    }
    for (const repo of repos) this.failures.delete(repo.host);
    return prs;
  }

  /** MRs whose source head is exactly this commit. An unknown commit is no MR, not a failure. */
  async fetchForCommit(cwd: string, sha: string): Promise<PrSummary[]> {
    const commit = sha.trim().toLowerCase();
    if (!/^[0-9a-f]{40}$/.test(commit)) return [];
    const repos = await this.resolveRepos(cwd);
    const prs: PrSummary[] = [];
    // A 404 is also what an inaccessible project returns, so it proves
    // nothing about the host: only a 2xx answer may clear its failure.
    const answeredHosts = new Set<string>();
    for (const repo of repos) {
      let rows: GitLabMrPayload[];
      try {
        rows = await this.api<GitLabMrPayload[]>(repo.host,
          `projects/${encodeURIComponent(`${repo.owner}/${repo.repo}`)}/repository/commits/${commit}/merge_requests?per_page=20`,
          { reportFailure: true, includeHeaders: true });
      } catch (error) {
        if (error instanceof GitLabReadError && error.status === 404) continue;
        throw error;
      }
      answeredHosts.add(repo.host);
      if (!Array.isArray(rows)) throw new Error("GitLab returned an invalid merge request list.");
      const heads = rows.filter((row) => row.sha?.toLowerCase() === commit);
      for (let index = 0; index < heads.length; index += API_CONCURRENCY) {
        prs.push(...await Promise.all(
          heads.slice(index, index + API_CONCURRENCY)
            .map((row) => this.fetchByRef({ ...repo, number: row.iid })),
        ));
      }
    }
    for (const host of answeredHosts) this.failures.delete(host);
    return prs;
  }
}
