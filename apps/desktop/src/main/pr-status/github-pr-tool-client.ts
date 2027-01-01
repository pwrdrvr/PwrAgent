import { ForgeCreateRefused } from "./forge-tool-contract";
import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { buildPwrAgentChildProcessEnv } from "../child-process-env";
import { discoverGhCommands } from "../settings/gh-discovery";
import { getDesktopSettingsService } from "../settings/desktop-settings-singleton";
import { beginGithubForgeStackRead, githubForgeStackRepository, githubForgeStacksIn, parseGithubForgeStack } from "../stacks/github-forge-stacks";
import { assertStackMergeBaseUnchanged, checkGithubStackMerge, githubStackLayersAboveNote, recheckDetachedMergeBase, type GithubNativeStack } from "../stacks/stack-merge-guard";
import { GITHUB_ASYNC_MERGE_REQUIRED, runGithubAsyncMerge } from "./github-async-merge";
import { redactForgeLog, type ForgeCiClient } from "./forge-ci-client";
import { describeMergeQueueRemoval, describeMergeQueueState } from "@pwragent/shared/pr-merge-queue";
import { type PrMergeQueueStatus } from "@pwragent/shared/contracts/navigation";
import { ForgeReadError, repositoryUrl, type ForgeRepository } from "./forge-tool-contract";
import {
  GITHUB_MERGE_QUEUE_GATE_QUERY,
  parseGithubMergeQueueGate,
  runGithubQueueMerge,
  type GithubMergeQueueGate,
} from "./github-merge-queue";
import { isMergeQueueRepository, mentionsMergeQueue, noteMergeQueueRepository } from "./merge-queue-repositories";
import { resolveArtifactType, type ForgeAttachment, type ForgePrToolArgs, type ForgePrToolOperation } from "./forge-pr-tool-contract";
import {
  ARTIFACT_ATTACHMENT_EXTENSIONS, BODY_READ_MAX_CHARS, COMMENT_READ_MAX_CHARS, UNTRUSTED, forgeWebUrl, num, pageArtifactBody, pageUnifiedDiff, payloadItems, payloadObject, positive, readValidatedArtifactBodyFile, readValidatedAttachment, str, untrusted, validateForgeAttachments,
  verifyReviewUrl, type ForgePrToolContext, type Payload,
} from "./forge-pr-tool-shared";

const execFileAsync = promisify(execFile);

export type GhRunResult = { stdout: string; stderr: string; exitCode: number };
export type GhRunner = (args: string[], options: {
  cwd?: string; signal?: AbortSignal; timeoutMs: number; beforeDispatch?: () => void;
  createRepository?: ForgeRepository;
}) => Promise<GhRunResult>;

const object = (value: unknown) => payloadObject(value, "GitHub");
const items = (value: unknown) => payloadItems(value, "GitHub");
function login(value: unknown): string | undefined {
  return value && typeof value === "object" ? str((value as Payload).login, 200) : undefined;
}
function logins(value: unknown): string[] {
  return Array.isArray(value) ? value.map(login).filter((name): name is string => Boolean(name)) : [];
}
function labelNames(value: unknown): string[] {
  return Array.isArray(value) ? value.map((label) => typeof label === "string" ? label : label && typeof label === "object" ? str((label as Payload).name, 200) : undefined).filter((name): name is string => Boolean(name)) : [];
}
function pullRequestSummary(r: ForgeRepository, p: Payload) {
  const number = positive(p.number, "pull request number");
  const head = p.head && typeof p.head === "object" ? p.head as Payload : {};
  const base = p.base && typeof p.base === "object" ? p.base as Payload : {};
  const headRepo = head.repo && typeof head.repo === "object" ? head.repo as Payload : {};
  return {
    number, title: str(p.title, 1000), state: str(p.state, 20), draft: p.draft === true,
    merged: p.merged === true || typeof p.merged_at === "string",
    mergeable: typeof p.mergeable === "boolean" ? p.mergeable : null, mergeableState: str(p.mergeable_state, 40),
    author: login(p.user),
    head: { ref: str(head.ref, 255), sha: str(head.sha, 64), repository: str(headRepo.full_name, 300) },
    base: { ref: str(base.ref, 255), sha: str(base.sha, 64) },
    labels: labelNames(p.labels), requestedReviewers: logins(p.requested_reviewers), assignees: logins(p.assignees),
    additions: num(p.additions), deletions: num(p.deletions), changedFiles: num(p.changed_files), commits: num(p.commits),
    comments: num(p.comments), reviewComments: num(p.review_comments), autoMerge: p.auto_merge ? true : p.auto_merge === null ? false : undefined,
    createdAt: str(p.created_at, 40), updatedAt: str(p.updated_at, 40), closedAt: str(p.closed_at, 40), mergedAt: str(p.merged_at, 40),
    url: forgeWebUrl(r, p.html_url, `/pull/${number}`),
  };
}
function issueSummary(r: ForgeRepository, p: Payload) {
  const number = positive(p.number, "issue number");
  const isPullRequest = Boolean(p.pull_request);
  return {
    number, isPullRequest, title: str(p.title, 1000), state: str(p.state, 20), stateReason: str(p.state_reason, 40),
    author: login(p.user), labels: labelNames(p.labels), assignees: logins(p.assignees), comments: num(p.comments),
    createdAt: str(p.created_at, 40), updatedAt: str(p.updated_at, 40), closedAt: str(p.closed_at, 40),
    url: forgeWebUrl(r, p.html_url, `/${isPullRequest ? "pull" : "issues"}/${number}`),
  };
}
function commentSummary(r: ForgeRepository, p: Payload) {
  return { id: positive(p.id, "comment id"), author: login(p.user), body: untrusted(p.body, COMMENT_READ_MAX_CHARS), createdAt: str(p.created_at, 40), updatedAt: str(p.updated_at, 40), url: forgeWebUrl(r, p.html_url, "") };
}
function pullRequestArtifactSummary(r: ForgeRepository, pullNumber: number, p: Payload, includeBody = false) {
  const number = positive(p.number, "artifact number");
  return {
    number,
    name: str(p.name, 256),
    type: str(p.type, 40),
    commitOid: str(p.commit_oid, 64) ?? null,
    creator: login(p.creator) ?? login(p.user),
    createdAt: str(p.created_at, 40),
    updatedAt: str(p.updated_at, 40),
    url: forgeWebUrl(r, p.html_url, `/pull/${pullNumber}/artifacts/${number}`),
    ...(includeBody ? { body: untrusted(p.body, BODY_READ_MAX_CHARS) } : {}),
  };
}
function pullRequestArtifactVersions(value: unknown) {
  if (!Array.isArray(value)) return undefined;
  return value
    .filter((entry): entry is Payload => Boolean(entry) && typeof entry === "object" && !Array.isArray(entry))
    .map((entry) => ({
      versionNumber: num(entry.version ?? entry.version_number ?? entry.number),
      commitOid: str(entry.commit_oid, 64) ?? null,
      creator: login(entry.actor) ?? login(entry.creator) ?? login(entry.user),
      createdAt: str(entry.created_at, 40),
      updatedAt: str(entry.updated_at, 40),
    }));
}
function unwrapPullRequestArtifact(payload: Payload): Payload {
  return payload.artifact && typeof payload.artifact === "object" && !Array.isArray(payload.artifact)
    ? payload.artifact as Payload
    : payload;
}

export type GhPrArtifactPublishRow = {
  status: "created" | "updated" | "skipped" | "failed";
  number?: number;
  name: string;
  source: string;
  reason?: string;
};

/**
 * Parses non-TTY tab-separated output from `gh pr-artifact publish`:
 * `<status>\t<number>\t<name>\t<source>\t<reason>`.
 */
export function parseGhPrArtifactPublishOutput(stdout: string): GhPrArtifactPublishRow | undefined {
  for (const rawLine of stdout.split(/\r?\n/)) {
    if (!rawLine) continue;
    const parts = rawLine.split("\t");
    if (parts.length < 3) continue;
    const status = parts[0];
    if (status !== "created" && status !== "updated" && status !== "skipped" && status !== "failed") continue;
    const rawNumber = parts[1]?.trim() ?? "";
    const parsedNumber = /^[1-9]\d*$/.test(rawNumber) ? Number(rawNumber) : undefined;
    const number = parsedNumber !== undefined && Number.isSafeInteger(parsedNumber) ? parsedNumber : undefined;
    const name = parts[2] ?? "";
    const source = parts[3] ?? "";
    const reason = parts.slice(4).join("\t").trim() || undefined;
    return { status, ...(number !== undefined ? { number } : {}), name, source, ...(reason ? { reason } : {}) };
  }
  return undefined;
}

async function defaultGhRunner(args: string[], options: Parameters<GhRunner>[1]): Promise<GhRunResult> {
  const creating = options.createRepository;
  let discovery;
  try {
    discovery = await discoverGhCommands({ configuredCommand: getDesktopSettingsService().resolveGhCommandPreference() });
  } catch (error) {
    if (!creating) throw error;
    throw new ForgeCreateRefused("unavailable", "PR creation stopped before dispatch. Check the GitHub CLI selection in Settings → Git.");
  }
  if (!discovery.selectedCommand) {
    const ErrorType = creating ? ForgeCreateRefused : ForgeReadError;
    throw new ErrorType("unavailable", "Install GitHub CLI or select its path in Settings → Git.");
  }
  options.beforeDispatch?.();
  try {
    // A configured relative path was probed from the app's cwd, not the staging directory.
    const selected = discovery.selectedCommand;
    // Keep symlink/.. traversal identical to the discovery probe.
    const command = creating && !path.isAbsolute(selected) && path.basename(selected) !== selected
      ? `${process.cwd()}${path.sep}${selected}`
      : selected;
    const { stdout, stderr } = await execFileAsync(command, args, {
      ...(options.cwd ? { cwd: options.cwd } : {}),
      env: { ...buildPwrAgentChildProcessEnv(process.env), GH_PROMPT_DISABLED: "1", GH_NO_UPDATE_NOTIFIER: "1", NO_COLOR: "1" },
      encoding: "utf8", timeout: options.timeoutMs, maxBuffer: 4 * 1024 * 1024,
      ...(options.signal ? { signal: options.signal } : {}),
    });
    return { stdout, stderr, exitCode: 0 };
  } catch (error) {
    const failure = error as { stdout?: string; stderr?: string; code?: unknown };
    if (options.signal?.aborted) {
      // execFile can receive the receipt before an abort. A final partial
      // line could end halfway through the number of a different PR.
      const output = failure.stdout ?? "";
      const receipt = creating && createdPullUrl(output.slice(0, output.lastIndexOf("\n") + 1), creating);
      if (receipt) return { stdout: receipt, stderr: "", exitCode: 1 };
      throw new ForgeReadError("cancelled", "GitHub request cancelled.");
    }
    if (creating && (failure.code === "ENOENT" || failure.code === "EACCES" || failure.code === "ENOTDIR")) {
      throw new ForgeCreateRefused("unavailable", "GitHub CLI could not start. Check its executable path and permissions in Settings → Git.");
    }
    return { stdout: failure.stdout ?? "", stderr: failure.stderr ?? "", exitCode: typeof failure.code === "number" ? failure.code : 1 };
  }
}

// Only a canonical PR URL for the requested repository confirms publication.
// Never send follow-up writes to a number taken from arbitrary command output.
function createdPullUrl(stdout: string, repository: ForgeRepository): string | undefined {
  const prefix = `${repositoryUrl(repository)}/pull/`;
  for (const line of stdout.split("\n").reverse()) {
    const value = line.trim();
    if (!value.toLowerCase().startsWith(prefix.toLowerCase())) continue;
    const number = value.slice(prefix.length);
    if (/^[1-9]\d*$/.test(number) && Number.isSafeInteger(Number(number))) return prefix + number;
  }
  return undefined;
}

function stagingFailure(error: unknown): ForgeReadError {
  const code = error instanceof ForgeReadError ? error.code : "unavailable";
  const advice = code === "forbidden" || code === "invalid_arguments"
    ? "Check attachment types, sizes and access within this thread's directories or the temp folder."
    : "Check attachment readability, temporary folder permissions and free space.";
  return new ForgeReadError(code, `PR creation stopped before dispatch while staging attachments. ${advice}`);
}

// Match the original body once. A filename can itself contain a shorter
// target's closing parenthesis, so match longer literals first.
function stageBodyReferences(body: string, targets: Map<string, string>): string {
  if (!targets.size || !body) return body;
  const literals = [...targets.keys()]
    .sort((a, b) => b.length - a.length)
    .map((target) => target.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
  return body.replace(new RegExp(literals.join("|"), "g"), (match) => targets.get(match)!);
}

function firstLine(value: string): string {
  return redactForgeLog(value.trim().split("\n").find((line) => line.trim()) ?? "").slice(0, 500);
}
function lastUrl(value: string, host: string): string | undefined {
  const urls = value.match(/https:\/\/[^\s]+/g) ?? [];
  return urls.reverse().find((url) => { try { return new URL(url).host === host; } catch { return false; } });
}

/**
 * The note a queued merge returns. The method an agent or operator picked
 * does not apply: the queue's ruleset sets it.
 */
function queuedNote(baseRef: string | undefined, autoMerge: boolean): string {
  const base = baseRef ? `${baseRef} requires` : "The base branch requires";
  return autoMerge
    ? `${base} a merge queue. The PR's checks have not passed yet, so GitHub auto-merge is on: GitHub adds the PR to the queue once they pass, and the queue merges it with its own method.`
    : `${base} a merge queue. The PR was added to it; the queue tests it again in a merge group and merges it with its own method.`;
}

const QUEUE_NEXT_STEP = "Nothing has merged yet. watch_thread_pull_request with notifyOn [\"merged\"] wakes this thread when the queue lands the PR, or if the queue removes it.";

/** The attachment-free GitHub create path, also used for an operator-confirmed Factory plan. */
export function createGithubPullRequest(
  request: ForgeCiClient["requestGithub"], repository: ForgeRepository,
  params: { title: string; head: string; base: string; body?: string; draft?: boolean },
  options?: { signal?: AbortSignal; prepareDispatch?: () => Promise<void>; beforeDispatch?: () => void },
) {
  const { title, head, base, body = "", draft = false } = params;
  return request(repository, {
    method: "POST", path: `repos/${encodeURIComponent(repository.owner)}/${encodeURIComponent(repository.repo)}/pulls`,
    body: { title, head, base, body, draft }, prepareDispatch: options?.prepareDispatch, beforeDispatch: options?.beforeDispatch,
  }, options?.signal);
}

function readGithubPullStackNumber(p: Payload): number | undefined {
  const stack = p.stack && typeof p.stack === "object" && !Array.isArray(p.stack) ? p.stack as Payload : undefined;
  const stackNumber = num(stack?.number);
  return stackNumber !== undefined && Number.isSafeInteger(stackNumber) && stackNumber >= 1 ? stackNumber : undefined;
}

/**
 * Given an existing GitHub stack's bottom-first PR numbers and a requested
 * bottom-first sequence, computes the non-empty suffix delta to append via
 * `POST /stacks/{n}/add`, or `undefined` if `requested` does not strictly
 * extend the top of `existing`. Exact-match replays are confirmed separately
 * by `confirmedGithubStack`.
 */
export function computeGithubStackExtensionDelta(
  existing: readonly number[],
  requested: readonly number[],
): number[] | undefined {
  if (existing.length === 0 || requested.length < 2) return undefined;
  if (!requested.every((pr) => Number.isSafeInteger(pr) && pr >= 1)) return undefined;
  // Find the longest non-empty prefix of `requested` that matches a suffix of `existing`.
  const maxOverlap = Math.min(existing.length, requested.length - 1);
  for (let overlap = maxOverlap; overlap >= 1; overlap--) {
    let matches = true;
    for (let i = 0; i < overlap; i++) {
      if (existing[existing.length - overlap + i] !== requested[i]) { matches = false; break; }
    }
    if (!matches) continue;
    const delta = requested.slice(overlap);
    const existingSet = new Set(existing);
    if (delta.length > 0 && new Set(delta).size === delta.length && delta.every((pr) => !existingSet.has(pr))) {
      return [...delta];
    }
  }
  return undefined;
}

function confirmedGithubStack(repository: ForgeRepository, value: unknown, requested: readonly number[]) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const { open, number: rawNumber } = value as Payload;
  const number = num(rawNumber);
  if (open !== true || number === undefined || !Number.isSafeInteger(number) || number < 1) return undefined;
  const stack = parseGithubForgeStack(repository, number, value);
  if (!stack || stack.layers.length !== requested.length) return undefined;
  const pullRequests = stack.layers.map((layer) => layer.number);
  if (pullRequests.some((pr, index) => pr !== requested[index])) return undefined;
  return { number, base: stack.trunk, pullRequests, parsed: stack };
}

function confirmedGithubStackEndingWith(repository: ForgeRepository, value: unknown, suffix: readonly number[]) {
  if (!value || typeof value !== "object" || Array.isArray(value) || suffix.length === 0) return undefined;
  const { open, number: rawNumber } = value as Payload;
  const number = num(rawNumber);
  if (open !== true || number === undefined || !Number.isSafeInteger(number) || number < 1) return undefined;
  const stack = parseGithubForgeStack(repository, number, value);
  if (!stack || stack.layers.length < suffix.length) return undefined;
  const pullRequests = stack.layers.map((layer) => layer.number);
  const offset = pullRequests.length - suffix.length;
  for (let i = 0; i < suffix.length; i++) {
    if (pullRequests[offset + i] !== suffix[i]) return undefined;
  }
  return { number, base: stack.trunk, pullRequests, parsed: stack };
}

export class GithubPrToolClient {
  constructor(private readonly options: {
    ci: Pick<ForgeCiClient, "requestGithub" | "withGithubAdmission">;
    runGh?: GhRunner;
    tempRoots?: string[];
  }) {}

  /** Whether `head` is a branch of the repository. Undefined for a fork's head or when GitHub cannot say. */
  async headBranchExists(r: ForgeRepository, head: string, signal?: AbortSignal): Promise<boolean | undefined> {
    if (r.provider !== "github" || head.includes(":")) return undefined;
    const ref = head.split("/").map(encodeURIComponent).join("/");
    try {
      await this.options.ci.requestGithub(r, { path: `repos/${encodeURIComponent(r.owner)}/${encodeURIComponent(r.repo)}/git/ref/heads/${ref}` }, signal);
      return true;
    } catch (error) {
      return error instanceof ForgeReadError && error.code === "not_found" ? false : undefined;
    }
  }

  /**
   * Whether the PR's base branch requires GitHub's merge queue, and where the
   * PR stands in it. Read before every merge: a queue never takes a direct
   * merge, and with bypass rights a direct merge would skip its checks.
   * Throws when it cannot tell; every caller then treats the branch as
   * having no queue, so a repository without one merges exactly as before.
   */
  async mergeQueueGate(r: ForgeRepository, number: number, signal?: AbortSignal): Promise<GithubMergeQueueGate> {
    const response = await this.options.ci.requestGithub(r, {
      graphql: true, path: "", body: { query: GITHUB_MERGE_QUEUE_GATE_QUERY, variables: { owner: r.owner, repo: r.repo, number } },
    }, signal);
    return parseGithubMergeQueueGate(object(response).data);
  }

  async mergeQueueRequirement(r: ForgeRepository, number: number, signal?: AbortSignal): Promise<{ kind: "merge_queue"; baseRef?: string } | undefined> {
    if (r.provider !== "github" || !isMergeQueueRepository(r.host, r.owner, r.repo)) return undefined;
    const gate = await this.mergeQueueGate(r, number, signal);
    return gate.required ? { kind: "merge_queue", ...(gate.baseRef ? { baseRef: gate.baseRef } : {}) } : undefined;
  }

  async execute(operation: ForgePrToolOperation, args: ForgePrToolArgs, ctx: ForgePrToolContext): Promise<unknown> {
    const r = ctx.repository;
    if (r.provider !== "github") throw new ForgeReadError("unsupported_provider", "This tool supports GitHub and GitHub Enterprise repositories. GitLab supports the CI read tools.");
    const repoPath = `repos/${encodeURIComponent(r.owner)}/${encodeURIComponent(r.repo)}`;
    let providerRequests = 0;
    const call = async (method: "GET" | "POST" | "PATCH" | "PUT" | "DELETE", route: string, body?: unknown, extra: { accept?: string; raw?: boolean; conditional?: boolean; onStatus?: (status: number) => void } = {}) => {
      providerRequests++;
      return await this.options.ci.requestGithub(r, { method, path: `${repoPath}${route}`, body, ...extra }, ctx.signal);
    };
    const artifactPreviewError = (error: unknown, mode: "read" | "write"): never => {
      if (error instanceof ForgeReadError && (error.code === "not_found" || error.code === "forbidden")) {
        const suffix = mode === "write"
          ? " Pull Request Artifacts is a GitHub Feature Preview. Enable it in GitHub → Profile → Feature preview → Pull Request Artifacts and confirm your token has pull request write access."
          : " Pull Request Artifacts is a GitHub Feature Preview. Enable it in GitHub → Profile → Feature preview → Pull Request Artifacts.";
        throw new ForgeReadError(error.code, `${error.message}${suffix}`);
      }
      throw error;
    };
    const graphql = async (query: string, variables: Record<string, unknown>) => {
      providerRequests++;
      const data = object(object(await this.options.ci.requestGithub(r, { graphql: true, path: "", body: { query, variables } }, ctx.signal)).data);
      return data;
    };
    const page = args.page ?? 1;
    const perPage = args.perPage ?? 20;
    const paging = new URLSearchParams({ page: String(page), per_page: String(perPage) });
    const done = <T extends Record<string, unknown>>(result: T) => ({ repository: r, source: "provider", fetchedAt: Date.now(), providerRequests, ...result });
    const pageInfo = (rows: unknown[]) => ({ page, perPage, nextPage: rows.length >= perPage ? page + 1 : null });

    const addToExistingGithubStack = async (
      stackNumber: number,
      delta: readonly number[],
      verifyBeforeRetry: string,
    ): Promise<{ created: true | null; confirmed: NonNullable<ReturnType<typeof confirmedGithubStackEndingWith>> }> => {
      const record = beginGithubForgeStackRead();
      let addFailure: ForgeReadError | undefined;
      let addedCreated: true | null = true;
      try {
        const addedResponse = await call("POST", `/stacks/${stackNumber}/add`, { pull_requests: delta });
        const confirmedAdded = confirmedGithubStackEndingWith(r, addedResponse, delta);
        if (confirmedAdded) {
          record(confirmedAdded.parsed);
          return { created: true, confirmed: confirmedAdded };
        }
      } catch (error) {
        if (!(error instanceof ForgeReadError)) throw error;
        if (error.code === "forbidden" || error.code === "unauthenticated") {
          throw new ForgeReadError(error.code, `${error.message} GitHub stack registration requires Pull requests write access.`);
        }
        if (["invalid_response", "response_too_large", "provider_error"].includes(error.code)) {
          addedCreated = null;
          addFailure = new ForgeReadError(error.code, `${error.message} ${verifyBeforeRetry}`);
        } else {
          throw error;
        }
      }
      const fetched = await call("GET", `/stacks/${stackNumber}`).catch(() => undefined);
      ctx.signal?.throwIfAborted();
      const confirmedFetched = confirmedGithubStackEndingWith(r, fetched, delta);
      if (confirmedFetched) {
        record(confirmedFetched.parsed);
        return { created: addedCreated, confirmed: confirmedFetched };
      }
      throw addFailure ?? new ForgeReadError("invalid_response", verifyBeforeRetry);
    };

    const registerOrExtendGithubStack = async (
      requested: readonly number[],
    ): Promise<{
      created: boolean | null;
      action: "created" | "added" | "existing";
      confirmed: NonNullable<ReturnType<typeof confirmedGithubStack>>;
    }> => {
      // A readback confirms this registration. It must not supersede a
      // newer extension that finished while the original receipt was pending.
      const record = beginGithubForgeStackRead();
      const pullUrl = `${repositoryUrl(r)}/pull/${requested[0]}`;
      const verifyBeforeRetry = `GitHub did not confirm the requested stack membership. Check the PR on GitHub for the native stack before retrying. ${pullUrl}`;
      let failure: ForgeReadError | undefined;
      let created: boolean | null = true;
      try {
        const response = await call("POST", "/stacks", { pull_requests: requested });
        const stack = confirmedGithubStack(r, response, requested);
        if (stack) {
          record(stack.parsed);
          return { created: true, action: "created", confirmed: stack };
        }
      } catch (error) {
        if (!(error instanceof ForgeReadError)) throw error;
        if (error.code === "forbidden" || error.code === "unauthenticated") {
          throw new ForgeReadError(error.code, `${error.message} GitHub stack registration requires Pull requests write access.`);
        }
        if (error.code === "rejected" || error.code === "conflict") {
          created = false;
          failure = error;
        } else if (["invalid_response", "response_too_large", "provider_error"].includes(error.code)) {
          created = null;
          failure = new ForgeReadError(error.code, `${error.message} ${verifyBeforeRetry}`);
        } else {
          throw error;
        }
      }
      // A replay, an incomplete receipt, or extending an existing open stack
      // can explain why POST /stacks did not create a brand-new stack.
      const existing = await call("GET", `/stacks?pull_request=${requested[0]}`)
        .then(items).catch(() => []);
      ctx.signal?.throwIfAborted();
      for (const candidate of existing) {
        const exact = confirmedGithubStack(r, candidate, requested);
        if (exact) {
          record(exact.parsed);
          return { created, action: created === null ? "created" : "existing", confirmed: exact };
        }
        if (created === false && candidate && typeof candidate === "object" && !Array.isArray(candidate)) {
          const candidateNumber = num((candidate as Payload).number);
          const candidateOpen = (candidate as Payload).open === true;
          const parsed = candidateOpen && candidateNumber !== undefined && Number.isSafeInteger(candidateNumber) && candidateNumber >= 1
            ? parseGithubForgeStack(r, candidateNumber, candidate)
            : undefined;
          if (!parsed) continue;
          const existingNumbers = parsed.layers.map((layer) => layer.number);
          const delta = computeGithubStackExtensionDelta(existingNumbers, requested);
          if (delta) {
            const added = await addToExistingGithubStack(parsed.number, delta, verifyBeforeRetry);
            return { created: added.created, action: "added", confirmed: added.confirmed };
          }
        }
      }
      throw failure ?? new ForgeReadError("invalid_response", verifyBeforeRetry);
    };

    if (operation === "create_pull_request_stack") {
      const registered = await registerOrExtendGithubStack(args.pullRequests!);
      return done({
        created: registered.created,
        action: registered.action,
        stack: {
          number: registered.confirmed.number,
          base: registered.confirmed.base,
          pullRequests: registered.confirmed.pullRequests,
        },
      });
    }

    if (operation === "rerun_failed_ci_jobs") {
      await call("POST", `/actions/runs/${args.runId}/rerun-failed-jobs`);
      // The re-run keeps the head. Its attempt number and head let a later
      // watch tell its result from the attempt it replaced. Best effort: the
      // re-run was accepted either way.
      let attempt: { runAttempt?: number; headSha?: string } = {};
      try {
        const run = object(await call("GET", `/actions/runs/${args.runId}`));
        const runAttempt = num(run.run_attempt);
        const headSha = str(run.head_sha, 64);
        attempt = { ...(runAttempt !== undefined ? { runAttempt } : {}), ...(headSha ? { headSha } : {}) };
      } catch (error) {
        if (ctx.signal?.aborted) throw error;
      }
      return done({ requested: true, runId: args.runId, ...attempt, scope: "failed_jobs_and_dependents", url: `${repositoryUrl(r)}/actions/runs/${args.runId}` });
    }

    const resolvePullRequestNumber = async (): Promise<number> => {
      if (args.number) return args.number;
      if (args.url) {
        let match: RegExpMatchArray | null = null;
        try {
          const url = new URL(args.url);
          match = url.protocol === "https:" && url.host.toLowerCase() === r.host.toLowerCase() ? url.pathname.match(/^\/([\w.-]+)\/([\w.-]+)\/pull\/([1-9]\d*)(?:\/|$)/) : null;
        } catch { /* Not a URL. */ }
        if (!match || match[1]!.toLowerCase() !== r.owner.toLowerCase() || match[2]!.toLowerCase() !== r.repo.toLowerCase()) {
          throw new ForgeReadError("forbidden", "The pull request URL is outside this thread's repository.");
        }
        return Number(match[3]);
      }
      const branch = args.branch ?? ctx.branch;
      const attached = ctx.attached.find((pr) => !branch || pr.headRefName === branch);
      if (attached) return attached.number;
      if (!branch || branch === "HEAD") throw new ForgeReadError("not_found", "This thread has no attached pull request or branch. Pass number, url or branch.");
      const rows = items(await call("GET", `/pulls?${new URLSearchParams({ head: `${r.owner}:${branch}`, state: "all", sort: "updated", direction: "desc", per_page: "5" })}`));
      if (!rows.length) throw new ForgeReadError("not_found", `No pull request has head ${r.owner}:${branch}. A fork's pull request needs number or url.`);
      return positive(rows[0]!.number, "pull request number");
    };
    const readPullRequest = async (number: number, withBody: boolean) => {
      const p = object(await call("GET", `/pulls/${number}`, undefined, { conditional: operation === "get_pull_request" }));
      verifyReviewUrl(ctx, p.html_url);
      const base = p.base && typeof p.base === "object" ? p.base as Payload : undefined;
      const baseRepo = base?.repo && typeof base.repo === "object" ? base.repo as Payload : undefined;
      const head = p.head && typeof p.head === "object" ? p.head as Payload : undefined;
      const headRepo = head?.repo && typeof head.repo === "object" ? head.repo as Payload : undefined;
      const headRepoFullName = str(headRepo?.full_name, 300);
      return {
        ...pullRequestSummary(r, p),
        ...(withBody ? { body: untrusted(p.body, BODY_READ_MAX_CHARS) } : {}),
        nodeId: str(p.node_id, 200),
        defaultBranch: str(baseRepo?.default_branch, 255),
        githubStackNumber: readGithubPullStackNumber(p),
        sameRepoHead: !headRepoFullName || headRepoFullName.toLowerCase() === `${r.owner}/${r.repo}`.toLowerCase(),
      };
    };
    // A node id names any thread the account can see. Check it belongs to this repository first.
    const assertReviewThreadInRepository = async (id: string): Promise<Payload> => {
      const node = object(object(await graphql("query($id:ID!){node(id:$id){... on PullRequestReviewThread{id isResolved pullRequest{number repository{nameWithOwner}}}}}", { id })).node ?? {});
      const owner = node.pullRequest && typeof node.pullRequest === "object" ? node.pullRequest as Payload : undefined;
      const repoName = owner?.repository && typeof owner.repository === "object" ? str((owner.repository as Payload).nameWithOwner, 300) : undefined;
      if (!owner || !repoName || repoName.toLowerCase() !== `${r.owner}/${r.repo}`.toLowerCase()) throw new ForgeReadError("forbidden", "That review thread is not in this thread's repository.");
      return owner;
    };
    const withoutNode = <T extends { nodeId?: string; defaultBranch?: string; githubStackNumber?: number; sameRepoHead?: boolean }>(
      { nodeId: _nodeId, defaultBranch: _defaultBranch, githubStackNumber: _githubStackNumber, sameRepoHead: _sameRepoHead, ...rest }: T,
    ) => rest;

    // gh owns attachment upload: GitHub has no public upload API.
    const runGhWithBody = async (
      ghArgs: string[], body: string, attachments: ForgeAttachment[], createHead?: string,
    ): Promise<{ url: string; warning?: string }> => {
      let dir: string | undefined;
      let staged = false;
      try {
        const validated = await validateForgeAttachments(attachments, { directories: ctx.directories, privateRoots: ctx.privateRoots, ...(this.options.tempRoots ? { tempRoots: this.options.tempRoots } : {}) });
        dir = await fs.mkdtemp(path.resolve(os.tmpdir(), "pwragent-gh-"));
        // gh reads private copies of the checked bytes, so a path swapped after
        // validation cannot publish another file. It rewrites a body reference
        // only when it equals the --attach path byte-for-byte, so references
        // move to the copy.
        const attachArgs: string[] = [];
        const targets = new Map<string, string>();
        for (const [index, attachment] of validated.entries()) {
          const copyDir = path.join(dir, String(index));
          await fs.mkdir(copyDir, { mode: 0o700 });
          const copy = path.join(copyDir, path.basename(attachment.path));
          await fs.writeFile(copy, await readValidatedAttachment(attachment), { mode: 0o600 });
          const target = `](${attachment.path})`;
          if (!targets.has(target)) targets.set(target, `](${copy})`);
          attachArgs.push("--attach", attachment.alt ? `${copy}#${attachment.alt}` : copy);
        }
        const bodyFile = path.join(dir, "body.md");
        await fs.writeFile(bodyFile, stageBodyReferences(body, targets), { encoding: "utf8", mode: 0o600 });
        const repoSpec = r.host === "github.com" ? `${r.owner}/${r.repo}` : `${r.host}/${r.owner}/${r.repo}`;
        const run = this.options.runGh ?? defaultGhRunner;
        // With an explicit repo and pushed head, create needs no local Git
        // checkout. The first linked directory may be unrelated or gone.
        const cwd = createHead ? dir : ctx.directories[0] ?? dir;
        staged = true;
        providerRequests++;
        const result = await this.options.ci.withGithubAdmission(r, ctx.signal, async () => {
          const check = createHead ? await ctx.prepareCreate?.(r, createHead) : undefined;
          // Both enrollment and CLI discovery may outlive the request.
          const beforeDispatch = createHead ? () => {
            ctx.signal?.throwIfAborted();
            check?.();
          } : undefined;
          // Only the runner knows when discovery is complete. Calling the
          // callback here would mark a cancelled request as already sent.
          return await run([...ghArgs, "-R", repoSpec, "--body-file", bodyFile, ...attachArgs], {
            cwd, signal: ctx.signal, timeoutMs: 120_000, beforeDispatch,
            createRepository: createHead ? r : undefined,
          });
        });
        const url = createHead ? createdPullUrl(result.stdout, r) : lastUrl(result.stdout, r.host);
        if (!url && /unknown flag:? --attach/i.test(result.stderr)) {
          const ErrorType = createHead ? ForgeCreateRefused : ForgeReadError;
          throw new ErrorType("unavailable", "Attaching files needs GitHub CLI 2.99 or later. Update gh (Settings → Git shows its version), or call again without attachments.");
        }
        if (createHead) {
          if (!url) {
            throw new ForgeReadError("provider_error",
              `GitHub CLI did not confirm PR creation (exit ${result.exitCode}). Check open PRs for this head and base before retrying.`);
          }
          return result.exitCode === 0 ? { url } : { url, warning: "PR created. Check the published body for missing attachments. Do not retry creation." };
        }
        if (!url) throw new ForgeReadError("provider_error", `gh ${ghArgs.slice(0, 2).join(" ")} failed: ${firstLine(result.stderr) || `exit ${result.exitCode}`}`);
        // gh still prints the URL when some attachments failed to upload.
        return { url, ...(result.exitCode !== 0 ? { warning: `Some attachments did not upload: ${firstLine(result.stderr)}` } : {}) };
      } catch (error) {
        if (createHead && !staged) throw stagingFailure(error);
        throw error;
      } finally {
        if (dir) {
          const cleanup = fs.rm(dir, { recursive: true, force: true });
          if (createHead) {
            await cleanup.catch(() => {
              followUps.push("Could not remove temporary PR attachment files. Check temporary folder permissions.");
            });
          } else {
            await cleanup;
          }
        }
      }
    };
    const runGhPrArtifactPublish = async (
      pullNumber: number,
      artifactName: string,
      body: string,
      attachments: ForgeAttachment[],
      commitOid?: string,
    ): Promise<GhPrArtifactPublishRow & { warning?: string }> => {
      const validated = await validateForgeAttachments(attachments, {
        directories: ctx.directories,
        privateRoots: ctx.privateRoots,
        extensions: ARTIFACT_ATTACHMENT_EXTENSIONS,
        ...(this.options.tempRoots ? { tempRoots: this.options.tempRoots } : {}),
      });
      const dir = await fs.mkdtemp(path.join(os.tmpdir(), "pwragent-gh-artifact-"));
      try {
        const attachArgs: string[] = [];
        for (const [index, attachment] of validated.entries()) {
          const copyDir = path.join(dir, String(index));
          await fs.mkdir(copyDir, { mode: 0o700 });
          const copy = path.join(copyDir, path.basename(attachment.path));
          await fs.writeFile(copy, await readValidatedAttachment(attachment), { mode: 0o600 });
          body = body.split(`](${attachment.path})`).join(`](${copy})`);
          attachArgs.push(`--attach=${attachment.alt ? `${copy}#${attachment.alt}` : copy}`);
        }
        const stagedBodyFile = path.join(dir, "body.md");
        await fs.writeFile(stagedBodyFile, body, { encoding: "utf8", mode: 0o600 });
        const repoSpec = r.host === "github.com" ? `${r.owner}/${r.repo}` : `${r.host}/${r.owner}/${r.repo}`;
        const run = this.options.runGh ?? defaultGhRunner;
        providerRequests++;
        const ghArgs = [
          "pr-artifact", "publish", String(pullNumber),
          "-R", repoSpec,
          `--name=${artifactName}`,
          "--type=generic",
          `--body-file=${stagedBodyFile}`,
          ...(commitOid !== undefined ? [`--commit=${commitOid}`] : []),
          ...attachArgs,
        ];
        const result = await this.options.ci.withGithubAdmission(
          r,
          ctx.signal,
          async () => await run(ghArgs, { cwd: ctx.directories[0] ?? dir, signal: ctx.signal, timeoutMs: 120_000 }),
        );
        if (/unknown command\s+"?pr-artifact"?|could not find extension/i.test(result.stderr)) {
          throw new ForgeReadError(
            "unavailable",
            "Uploading pull request artifact attachments requires the gh-pr-artifact extension. Install it with: gh extension install github/gh-pr-artifact, or publish without attachments.",
          );
        }
        const parsed = parseGhPrArtifactPublishOutput(result.stdout);
        if (!parsed) {
          throw new ForgeReadError("provider_error", `gh pr-artifact publish failed: ${firstLine(result.stderr) || firstLine(result.stdout) || `exit ${result.exitCode}`}`);
        }
        if (parsed.status === "failed") {
          throw new ForgeReadError("provider_error", `gh pr-artifact publish failed: ${redactForgeLog(parsed.reason ?? (firstLine(result.stderr) || `exit ${result.exitCode}`))}`);
        }
        if (result.exitCode !== 0 && (parsed.number === undefined || (parsed.status !== "created" && parsed.status !== "updated"))) {
          throw new ForgeReadError("provider_error", `gh pr-artifact publish failed: ${firstLine(result.stderr) || `exit ${result.exitCode}`}`);
        }
        return {
          ...parsed,
          ...(result.exitCode !== 0
            ? { warning: `Some attachments did not upload: ${firstLine(result.stderr) || `exit ${result.exitCode}`}` }
            : {}),
        };
      } finally {
        await fs.rm(dir, { recursive: true, force: true });
      }
    };
    const numberFromUrl = (url: string, kind: "pull" | "issues"): number => {
      const match = new URL(url).pathname.match(kind === "pull" ? /\/pull\/(\d+)/ : /\/(?:issues|pull)\/(\d+)/);
      if (!match) throw new ForgeReadError("invalid_response", "gh did not return the new item's URL.");
      return Number(match[1]);
    };
    const followUps: string[] = [];
    const attempt = async (what: string, work: () => Promise<unknown>) => {
      try { await work(); } catch (error) { followUps.push(`${what}: ${error instanceof ForgeReadError ? error.message : "request failed"}`); }
    };
    const applyLabelsAndReviewers = async (number: number, isPullRequest: boolean) => {
      if (args.addLabels?.length) await attempt("Adding labels", () => call("POST", `/issues/${number}/labels`, { labels: args.addLabels }));
      for (const label of args.removeLabels ?? []) {
        await attempt(`Removing label ${label}`, async () => {
          try { await call("DELETE", `/issues/${number}/labels/${encodeURIComponent(label)}`); }
          catch (error) { if (!(error instanceof ForgeReadError && error.code === "not_found")) throw error; }
        });
      }
      if (isPullRequest && args.reviewers?.length) {
        const users = args.reviewers.filter((name) => !name.includes("/"));
        const teams = args.reviewers.filter((name) => name.includes("/")).map((name) => name.split("/").pop()!);
        await attempt("Requesting reviewers", () => call("POST", `/pulls/${number}/requested_reviewers`, { reviewers: users, team_reviewers: teams }));
      }
    };
    const writeResult = <T extends Record<string, unknown>>(result: T) => done({ ...result, ...(followUps.length ? { followUpErrors: followUps } : {}) });
    const autoRegisterGithubStack = async (
      prNumber: number,
      baseRef: string | undefined,
      prState: string | undefined,
      meta: { defaultBranch?: string; githubStackNumber?: number; sameRepoHead?: boolean } = {},
    ): Promise<{
      githubStack?: { number: number; base: string; pullRequests: number[]; action: "created" | "added" | "existing" };
      stackWarning?: string;
    }> => {
      if (
        args.registerStack === false
        || prState !== "open"
        || !baseRef
        || meta.githubStackNumber !== undefined
        || meta.sameRepoHead === false
        || (meta.defaultBranch !== undefined && baseRef === meta.defaultBranch)
      ) {
        return {};
      }
      try {
        const MAX_AUTO_STACK_DEPTH = 16;
        const repoFullNameLower = `${r.owner}/${r.repo}`.toLowerCase();
        const stackRepoKey = githubForgeStackRepository(r);
        const chainTopDown: number[] = [prNumber];
        const visitedPrs = new Set<number>([prNumber]);
        const visitedBranches = new Set<string>([baseRef]);
        let resolvedDefaultBranch = meta.defaultBranch;
        let targetBranch = baseRef;
        let parentStackNumber: number | undefined;
        const verifyBeforeRetry = `GitHub did not confirm the requested stack membership. Check the PR on GitHub for the native stack before retrying. ${repositoryUrl(r)}/pull/${prNumber}`;
        for (let depth = 0; depth < MAX_AUTO_STACK_DEPTH; depth++) {
          const rows = items(await call("GET", `/pulls?${new URLSearchParams({
            head: `${r.owner}:${targetBranch}`, state: "open", sort: "updated", direction: "desc", per_page: "5",
          })}`));
          const parent = rows.find((row) => {
            const rowHead = row.head && typeof row.head === "object" ? row.head as Payload : undefined;
            const rowHeadRepo = rowHead?.repo && typeof rowHead.repo === "object" ? rowHead.repo as Payload : undefined;
            const rowHeadRepoFullName = str(rowHeadRepo?.full_name, 300);
            const rowNumber = num(row.number);
            return rowNumber !== undefined && Number.isSafeInteger(rowNumber) && rowNumber >= 1
              && str(rowHead?.ref, 255) === targetBranch
              && (!rowHeadRepoFullName || rowHeadRepoFullName.toLowerCase() === repoFullNameLower);
          });
          if (!parent) break;
          const parentNumber = positive(parent.number, "pull request number");
          if (visitedPrs.has(parentNumber)) break;
          const existingStack = readGithubPullStackNumber(parent);
          if (existingStack !== undefined) {
            parentStackNumber = existingStack;
            break;
          }
          // When GitHub's PR list payload omits `.stack`, check PwrAgent's
          // recorded native stacks so extending a stack stays O(1) in depth
          // instead of walking every ancestor PR.
          const cachedStack = githubForgeStacksIn(stackRepoKey).find((known) => {
            const top = known.layers[known.layers.length - 1];
            return top?.number === parentNumber && top.open;
          });
          if (cachedStack) {
            const delta = [...chainTopDown].reverse();
            try {
              const added = await addToExistingGithubStack(cachedStack.number, delta, verifyBeforeRetry);
              return {
                githubStack: {
                  number: added.confirmed.number,
                  base: added.confirmed.base,
                  pullRequests: added.confirmed.pullRequests,
                  action: "added",
                },
              };
            } catch (error) {
              // Stale cache (deleted, closed, or forked stack): fall through to
              // walk the live parent chain and let POST /stacks reconcile.
              if (!(error instanceof ForgeReadError)
                || !["not_found", "rejected", "conflict"].includes(error.code)) {
                throw error;
              }
            }
          }
          visitedPrs.add(parentNumber);
          chainTopDown.push(parentNumber);
          const parentBaseObj = parent.base && typeof parent.base === "object" ? parent.base as Payload : undefined;
          const parentBaseRepo = parentBaseObj?.repo && typeof parentBaseObj.repo === "object" ? parentBaseObj.repo as Payload : undefined;
          resolvedDefaultBranch ??= str(parentBaseRepo?.default_branch, 255);
          const parentBase = str(parentBaseObj?.ref, 255);
          if (!parentBase
            || (resolvedDefaultBranch !== undefined && parentBase === resolvedDefaultBranch)
            || visitedBranches.has(parentBase)) {
            break;
          }
          visitedBranches.add(parentBase);
          targetBranch = parentBase;
        }
        if (parentStackNumber !== undefined) {
          const delta = [...chainTopDown].reverse();
          const added = await addToExistingGithubStack(parentStackNumber, delta, verifyBeforeRetry);
          return {
            githubStack: {
              number: added.confirmed.number,
              base: added.confirmed.base,
              pullRequests: added.confirmed.pullRequests,
              action: "added",
            },
          };
        }
        if (chainTopDown.length < 2) return {};
        const requested = [...chainTopDown].reverse();
        const registered = await registerOrExtendGithubStack(requested);
        return {
          githubStack: {
            number: registered.confirmed.number,
            base: registered.confirmed.base,
            pullRequests: registered.confirmed.pullRequests,
            action: registered.action,
          },
        };
      } catch (error) {
        // Stacks disabled on this repository (404) is normal; stay silent.
        if (error instanceof ForgeReadError && error.code === "not_found") return {};
        return {
          stackWarning: `Automatic GitHub stack registration did not complete: ${error instanceof ForgeReadError ? error.message : "request failed"}`,
        };
      }
    };

    switch (operation) {
      case "get_pull_request": {
        // A queue changes what merging means, so in a repository that has
        // one the read says where it stands. It runs beside the PR read and
        // never fails it; a repository without a queue makes no extra request.
        const number = await resolvePullRequestNumber();
        const queueRepository = isMergeQueueRepository(r.host, r.owner, r.repo);
        if (queueRepository) providerRequests++;
        const [raw, gate] = await Promise.all([
          readPullRequest(number, true),
          queueRepository ? this.mergeQueueGate(r, number, ctx.signal).catch(() => undefined) : undefined,
        ]);
        const pr = withoutNode(raw);
        const removedDetail = describeMergeQueueRemoval(gate?.status);
        const mergeQueue = gate?.required || gate?.status ? {
          required: gate.required,
          state: gate.status?.state ?? "not_queued",
          ...(gate.status?.position ? { position: gate.status.position } : {}),
          ...(gate.status?.removedReason ? { removedReason: gate.status.removedReason } : {}),
          ...(removedDetail ? { removedDetail } : {}),
        } : undefined;
        return done({ pullRequest: { ...pr, defaultBranch: raw.defaultBranch, ...(mergeQueue ? { mergeQueue } : {}) }, trust: "untrusted", warning: UNTRUSTED });
      }
      case "list_pull_requests": {
        const query = new URLSearchParams({ state: args.state ?? "open", sort: "updated", direction: "desc", page: String(page), per_page: String(perPage) });
        if (args.head) query.set("head", args.head.includes(":") ? args.head : `${r.owner}:${args.head}`);
        if (args.base) query.set("base", args.base);
        const rows = items(await call("GET", `/pulls?${query}`));
        return done({ pullRequests: rows.slice(0, perPage).map((p) => pullRequestSummary(r, p)), ...pageInfo(rows) });
      }
      case "list_pull_request_files": {
        const rows = items(await call("GET", `/pulls/${args.number}/files?${paging}`));
        const files = rows.slice(0, perPage).map((f) => ({
          path: str(f.filename, 4096), previousPath: str(f.previous_filename, 4096), status: str(f.status, 20),
          additions: num(f.additions), deletions: num(f.deletions), changes: num(f.changes),
          ...(args.includePatch ? { patch: untrusted(f.patch, 4000) } : {}),
        }));
        return done({ number: args.number, files, ...pageInfo(rows), limit: "GitHub lists at most 3,000 files per pull request." });
      }
      case "get_pull_request_diff": {
        let raw: unknown;
        try {
          raw = await call("GET", `/pulls/${args.number}`, undefined, { accept: "application/vnd.github.diff", raw: true });
        } catch (error) {
          if (error instanceof ForgeReadError && /HTTP 406/.test(error.message)) throw new ForgeReadError("diff_too_large", "GitHub will not render this diff. Use list_pull_request_files with includePatch, or read the files locally.");
          throw error;
        }
        if (typeof raw !== "string") throw new ForgeReadError("invalid_response", "GitHub returned an invalid diff.");
        return done(pageUnifiedDiff(raw, args));
      }
      case "list_pull_request_reviews": {
        const rows = items(await call("GET", `/pulls/${args.number}/reviews?${paging}`));
        return done({
          number: args.number, trust: "untrusted", warning: UNTRUSTED, ...pageInfo(rows),
          reviews: rows.slice(0, perPage).map((p) => ({ id: positive(p.id, "review id"), author: login(p.user), state: str(p.state, 40), body: untrusted(p.body, COMMENT_READ_MAX_CHARS), commitId: str(p.commit_id, 64), submittedAt: str(p.submitted_at, 40), url: forgeWebUrl(r, p.html_url, `/pull/${args.number}`) })),
        });
      }
      case "list_pull_request_review_threads": {
        const data = await graphql(`query($owner:String!,$repo:String!,$number:Int!,$first:Int!,$after:String){repository(owner:$owner,name:$repo){pullRequest(number:$number){reviewThreads(first:$first,after:$after){pageInfo{hasNextPage endCursor} nodes{id isResolved isOutdated path line originalLine startLine diffSide resolvedBy{login} comments(first:20){totalCount nodes{databaseId author{login} body createdAt url}}}}}}}`,
          { owner: r.owner, repo: r.repo, number: args.number, first: args.perPage ?? 20, after: args.after ?? null });
        const pullRequest = object(object(data.repository).pullRequest);
        const connection = object(pullRequest.reviewThreads);
        const info = object(connection.pageInfo);
        const threads = items(connection.nodes).map((t) => {
          const comments = object(t.comments);
          return {
            reviewThreadId: str(t.id, 200), isResolved: t.isResolved === true, isOutdated: t.isOutdated === true,
            path: str(t.path, 4096), line: num(t.line) ?? null, originalLine: num(t.originalLine) ?? null, startLine: num(t.startLine) ?? null, side: str(t.diffSide, 10), resolvedBy: login(t.resolvedBy),
            commentCount: num(comments.totalCount),
            comments: items(comments.nodes).map((c) => ({ commentId: num(c.databaseId), author: login(c.author), body: untrusted(c.body, COMMENT_READ_MAX_CHARS), createdAt: str(c.createdAt, 40), url: forgeWebUrl(r, c.url, `/pull/${args.number}`) })),
          };
        });
        return done({
          number: args.number, trust: "untrusted", warning: UNTRUSTED,
          threads: args.unresolvedOnly ? threads.filter((t) => !t.isResolved) : threads,
          filteredUnresolved: args.unresolvedOnly === true,
          next: info.hasNextPage === true ? { after: str(info.endCursor, 500) } : null,
          usage: "Reply with reply_to_review_comment using a commentId; resolve with resolve_review_thread using reviewThreadId.",
        });
      }
      case "list_pull_request_artifacts": {
        const query = new URLSearchParams({ page: String(page), per_page: String(perPage) });
        if (args.commitOid !== undefined) query.set("commit_oid", args.commitOid.toLowerCase());
        const rows = items(await call("GET", `/pulls/${args.number}/artifacts?${query}`, undefined, { conditional: true }).catch((error) => artifactPreviewError(error, "read")));
        return done({
          number: args.number,
          artifacts: rows.slice(0, perPage).map((p) => pullRequestArtifactSummary(r, args.number!, p, args.includeBody === true)),
          ...pageInfo(rows),
          ...(args.includeBody ? { trust: "untrusted", warning: UNTRUSTED } : {}),
        });
      }
      case "get_pull_request_artifact": {
        const envelope = object(await call("GET", `/pulls/${args.number}/artifacts/${args.artifactNumber}`, undefined, { conditional: true }).catch((error) => artifactPreviewError(error, "read")));
        const item = unwrapPullRequestArtifact(envelope);
        const versions = pullRequestArtifactVersions(envelope.versions ?? item.versions);
        const body = pageArtifactBody(typeof item.body === "string" ? item.body : "", args);
        return done({
          number: args.number,
          artifact: {
            ...pullRequestArtifactSummary(r, args.number!, item, false),
            ...(versions ? { versions } : {}),
            ...(typeof envelope.has_next_page === "boolean" ? { hasMoreVersions: envelope.has_next_page } : {}),
          },
          body,
          trust: "untrusted",
          warning: UNTRUSTED,
        });
      }
      case "publish_pull_request_artifact": {
        const artifactType = resolveArtifactType(args.artifactType, args.bodyFile);
        const content = args.bodyFile !== undefined
          ? (await readValidatedArtifactBodyFile(args.bodyFile, {
            directories: ctx.directories,
            privateRoots: ctx.privateRoots,
            ...(this.options.tempRoots ? { tempRoots: this.options.tempRoots } : {}),
          })).content
          : args.body!;
        if (args.attachments?.length) {
          const normalizedCommitOid = args.commitOid ? args.commitOid.toLowerCase() : args.commitOid;
          const published = await runGhPrArtifactPublish(args.number!, args.artifactName!, content, args.attachments, normalizedCommitOid);
          let artifact: (Omit<ReturnType<typeof pullRequestArtifactSummary>, "commitOid"> & { commitOid?: string | null }) | undefined;
          let readbackWarning: string | undefined;
          if (published.number !== undefined) {
            try {
              const envelope = object(await call("GET", `/pulls/${args.number}/artifacts/${published.number}`));
              artifact = pullRequestArtifactSummary(r, args.number!, unwrapPullRequestArtifact(envelope), false);
            } catch (error) {
              if (ctx.signal?.aborted) throw error;
              readbackWarning = error instanceof ForgeReadError ? error.message : "Could not read back published artifact metadata.";
              artifact = {
                number: published.number,
                name: published.name || args.artifactName!,
                type: artifactType,
                ...(args.commitOid === "" ? { commitOid: null } : normalizedCommitOid ? { commitOid: normalizedCommitOid } : {}),
                creator: undefined,
                createdAt: undefined,
                updatedAt: undefined,
                url: `${repositoryUrl(r)}/pull/${args.number}/artifacts/${published.number}`,
              };
            }
          }
          return writeResult({
            created: published.status === "created",
            ...(published.status === "skipped" ? { skipped: true } : {}),
            number: args.number,
            ...(artifact ? { artifact, url: artifact.url } : {}),
            ...(published.warning ? { warning: published.warning } : {}),
            ...(readbackWarning ? { readbackWarning } : {}),
          });
        }
        // GitHub's REST PUT rejects `commit_oid: ""` (422) and creates an
        // unassociated artifact when `commit_oid` is omitted. Resolve the PR's
        // head SHA when omitted so REST matches `gh pr-artifact publish`, and
        // omit `commit_oid` when the caller explicitly passes `""`.
        let resolvedCommitOid: string | undefined;
        if (args.commitOid === undefined) {
          const pr = await readPullRequest(args.number!, false);
          if (pr.head.sha) resolvedCommitOid = pr.head.sha.toLowerCase();
        } else if (args.commitOid !== "") {
          resolvedCommitOid = args.commitOid.toLowerCase();
        }
        let statusCode: number | undefined;
        const payload = {
          type: artifactType,
          body: content,
          ...(resolvedCommitOid !== undefined ? { commit_oid: resolvedCommitOid } : {}),
        };
        const p = object(await call(
          "PUT",
          `/pulls/${args.number}/artifacts/${encodeURIComponent(args.artifactName!)}`,
          payload,
          { onStatus: (status) => { statusCode = status; } },
        ).catch((error) => artifactPreviewError(error, "write")));
        const artifact = pullRequestArtifactSummary(r, args.number!, unwrapPullRequestArtifact(p), false);
        const created = statusCode !== undefined
          ? statusCode === 201
          : artifact.createdAt !== undefined && artifact.updatedAt !== undefined
            ? artifact.createdAt === artifact.updatedAt
            : true;
        return writeResult({ created, number: args.number, artifact, url: artifact.url });
      }
      case "delete_pull_request_artifact": {
        const target = args.artifactNumber !== undefined
          ? String(args.artifactNumber)
          : encodeURIComponent(args.artifactName!);
        await call("DELETE", `/pulls/${args.number}/artifacts/${target}`).catch((error) => artifactPreviewError(error, "write"));
        return writeResult({
          deleted: true,
          number: args.number,
          ...(args.artifactNumber !== undefined ? { artifactNumber: args.artifactNumber } : {}),
          ...(args.artifactName !== undefined ? { artifactName: args.artifactName } : {}),
        });
      }
      case "get_issue": {
        const p = object(await call("GET", `/issues/${args.number}`));
        return done({ issue: { ...issueSummary(r, p), body: untrusted(p.body, BODY_READ_MAX_CHARS) }, trust: "untrusted", warning: UNTRUSTED });
      }
      case "list_issue_comments": {
        const rows = items(await call("GET", `/issues/${args.number}/comments?${paging}`));
        return done({ number: args.number, comments: rows.slice(0, perPage).map((p) => commentSummary(r, p)), trust: "untrusted", warning: UNTRUSTED, ...pageInfo(rows), scope: "Conversation comments. Inline review comments are in list_pull_request_review_threads." });
      }
      case "search_issues": {
        const qualifiers = [`repo:${r.owner}/${r.repo}`, args.kind === "pr" ? "is:pr" : args.kind === "issue" ? "is:issue" : "", args.state === "open" ? "is:open" : args.state === "closed" ? "is:closed" : ""].filter(Boolean);
        providerRequests++;
        const payload = object(await this.options.ci.requestGithub(r, { path: `search/issues?${new URLSearchParams({ q: `${qualifiers.join(" ")} ${args.query}`, page: String(page), per_page: String(perPage) })}` }, ctx.signal));
        const rows = items(payload.items);
        return done({ totalCount: num(payload.total_count), incompleteResults: payload.incomplete_results === true, results: rows.slice(0, perPage).map((p) => issueSummary(r, p)), ...pageInfo(rows) });
      }

      case "create_pull_request": {
        const head = args.head ?? ctx.branch;
        if (!head || head === "HEAD") throw new ForgeReadError("invalid_arguments", "Pass head: this thread has no checked-out branch. Push the branch first.");
        const base = args.base ?? str(object(await call("GET", "")).default_branch, 255);
        if (!base) throw new ForgeReadError("invalid_response", "GitHub did not report the default branch. Pass base.");
        let number: number;
        let warning: string | undefined;
        if (args.attachments?.length) {
          const created = await runGhWithBody(["pr", "create", "--head", head, "--base", base, "--title", args.title!, ...(args.draft ? ["--draft"] : [])], args.body ?? "", args.attachments, head);
          number = numberFromUrl(created.url, "pull");
          warning = created.warning;
        } else {
          providerRequests++;
          let check: (() => void) | undefined;
          const created = object(await createGithubPullRequest((...params) => this.options.ci.requestGithub(...params), r,
            { title: args.title!, head, base, body: args.body, draft: args.draft }, {
              signal: ctx.signal,
              prepareDispatch: async () => { check = await ctx.prepareCreate?.(r, head); },
              beforeDispatch: () => check?.(),
            }).catch(error => {
              if (error instanceof ForgeReadError
                && ["forbidden", "rejected", "conflict", "unauthenticated", "not_found", "rate_limited"].includes(error.code)) {
                throw new ForgeCreateRefused(error.code, error.message);
              }
              throw error;
            }));
          number = positive(created.number, "pull request number");
        }
        await applyLabelsAndReviewers(number, true);
        let rawPr;
        try {
          rawPr = await readPullRequest(number, false);
          if (args.attachments?.length && (rawPr.number !== number
            || rawPr.url.toLowerCase() !== `${repositoryUrl(r)}/pull/${number}`.toLowerCase())) {
            throw new ForgeReadError("invalid_response", "GitHub returned a different pull request.");
          }
        } catch (error) {
          if (!args.attachments?.length) throw error;
          const url = `${repositoryUrl(r)}/pull/${number}`;
          followUps.push("PR created, but its details could not be read. Use get_pull_request to verify it. Do not retry creation.");
          return writeResult({
            created: true, pullRequest: { number, url }, url,
            ...(args.base !== undefined && args.registerStack !== false ? {
              stackWarning: "Automatic stack registration was not attempted. If the base is another open PR’s branch, use create_pull_request_stack with the existing PR numbers in bottom-first order.",
            } : {}),
            ...(warning ? { attachmentWarning: warning } : {}),
          });
        }
        const pr = withoutNode(rawPr);
        const stackResult = args.base !== undefined
          ? await autoRegisterGithubStack(number, pr.base.ref ?? base, pr.state, {
            defaultBranch: rawPr.defaultBranch,
            githubStackNumber: rawPr.githubStackNumber,
            sameRepoHead: rawPr.sameRepoHead,
          })
          : {};
        return writeResult({
          created: true, pullRequest: pr, url: pr.url,
          ...(warning ? { attachmentWarning: warning } : {}),
          ...stackResult,
        });
      }
      case "update_pull_request": {
        const current = await readPullRequest(args.number!, false);
        const patch: Record<string, unknown> = {};
        if (args.title !== undefined) patch.title = args.title;
        if (args.base !== undefined) patch.base = args.base;
        if (args.state !== undefined) patch.state = args.state;
        if (args.body !== undefined && !args.attachments?.length) patch.body = args.body;
        if (Object.keys(patch).length) await call("PATCH", `/pulls/${args.number}`, patch);
        let warning: string | undefined;
        if (args.attachments?.length) warning = (await runGhWithBody(["pr", "edit", String(args.number)], args.body!, args.attachments)).warning;
        if (args.draft !== undefined && args.draft !== current.draft) {
          if (!current.nodeId) throw new ForgeReadError("invalid_response", "GitHub did not return the pull request's node id.");
          await graphql(args.draft
            ? "mutation($id:ID!){convertPullRequestToDraft(input:{pullRequestId:$id}){pullRequest{isDraft}}}"
            : "mutation($id:ID!){markPullRequestReadyForReview(input:{pullRequestId:$id}){pullRequest{isDraft}}}", { id: current.nodeId });
        }
        await applyLabelsAndReviewers(args.number!, true);
        const rawPr = await readPullRequest(args.number!, false);
        const pr = withoutNode(rawPr);
        const stackResult = args.base !== undefined
          ? await autoRegisterGithubStack(args.number!, pr.base.ref ?? args.base, pr.state, {
            defaultBranch: rawPr.defaultBranch,
            githubStackNumber: rawPr.githubStackNumber,
            sameRepoHead: rawPr.sameRepoHead,
          })
          : {};
        return writeResult({
          updated: true, pullRequest: pr, url: pr.url,
          ...(warning ? { attachmentWarning: warning } : {}),
          ...stackResult,
        });
      }
      case "add_issue_comment": {
        if (args.attachments?.length) {
          const issue = object(await call("GET", `/issues/${args.number}`));
          const created = await runGhWithBody([issue.pull_request ? "pr" : "issue", "comment", String(args.number)], args.body!, args.attachments);
          return writeResult({ created: true, number: args.number, url: created.url, ...(created.warning ? { attachmentWarning: created.warning } : {}) });
        }
        const comment = object(await call("POST", `/issues/${args.number}/comments`, { body: args.body }));
        return writeResult({ created: true, number: args.number, commentId: positive(comment.id, "comment id"), url: forgeWebUrl(r, comment.html_url, `/issues/${args.number}`) });
      }
      case "reply_to_review_comment": {
        if (args.reviewThreadId) {
          await assertReviewThreadInRepository(args.reviewThreadId);
          const data = await graphql("mutation($id:ID!,$body:String!){addPullRequestReviewThreadReply(input:{pullRequestReviewThreadId:$id,body:$body}){comment{databaseId url}}}", { id: args.reviewThreadId, body: args.body });
          const comment = object(object(data.addPullRequestReviewThreadReply).comment);
          return writeResult({ created: true, number: args.number, reviewThreadId: args.reviewThreadId, commentId: num(comment.databaseId), url: forgeWebUrl(r, comment.url, `/pull/${args.number}`) });
        }
        const reply = object(await call("POST", `/pulls/${args.number}/comments/${args.commentId}/replies`, { body: args.body }));
        return writeResult({ created: true, number: args.number, inReplyTo: args.commentId, commentId: positive(reply.id, "comment id"), url: forgeWebUrl(r, reply.html_url, `/pull/${args.number}`) });
      }
      case "submit_pull_request_review": {
        const review = object(await call("POST", `/pulls/${args.number}/reviews`, {
          event: args.event,
          ...(args.body ? { body: args.body } : {}),
          ...(args.commitId ? { commit_id: args.commitId } : {}),
          ...(args.comments?.length ? { comments: args.comments.map((c) => ({ path: c.path, line: c.line, side: c.side ?? "RIGHT", ...(c.startLine ? { start_line: c.startLine, start_side: c.startSide ?? c.side ?? "RIGHT" } : {}), body: c.body })) } : {}),
        }));
        return writeResult({ submitted: true, number: args.number, reviewId: positive(review.id, "review id"), state: str(review.state, 40), url: forgeWebUrl(r, review.html_url, `/pull/${args.number}`) });
      }
      case "resolve_review_thread": {
        const owner = await assertReviewThreadInRepository(args.reviewThreadId!);
        const mutation = args.resolved
          ? "mutation($id:ID!){resolveReviewThread(input:{threadId:$id}){thread{id isResolved}}}"
          : "mutation($id:ID!){unresolveReviewThread(input:{threadId:$id}){thread{id isResolved}}}";
        const data = await graphql(mutation, { id: args.reviewThreadId });
        const thread = object(object(data[args.resolved ? "resolveReviewThread" : "unresolveReviewThread"]).thread);
        return writeResult({ reviewThreadId: args.reviewThreadId, number: num(owner?.number), isResolved: thread.isResolved === true });
      }
      case "create_issue": {
        let number: number;
        let warning: string | undefined;
        if (args.attachments?.length) {
          const created = await runGhWithBody(["issue", "create", "--title", args.title!], args.body ?? "", args.attachments);
          number = numberFromUrl(created.url, "issues");
          warning = created.warning;
        } else {
          number = positive(object(await call("POST", "/issues", { title: args.title, body: args.body ?? "" })).number, "issue number");
        }
        await applyLabelsAndReviewers(number, false);
        const issue = issueSummary(r, object(await call("GET", `/issues/${number}`)));
        return writeResult({ created: true, issue, url: issue.url, ...(warning ? { attachmentWarning: warning } : {}) });
      }
      case "update_issue": {
        const patch: Record<string, unknown> = {};
        if (args.title !== undefined) patch.title = args.title;
        if (args.state !== undefined) patch.state = args.state;
        if (args.stateReason !== undefined) patch.state_reason = args.stateReason;
        if (args.body !== undefined && !args.attachments?.length) patch.body = args.body;
        if (Object.keys(patch).length) await call("PATCH", `/issues/${args.number}`, patch);
        let warning: string | undefined;
        if (args.attachments?.length) warning = (await runGhWithBody(["issue", "edit", String(args.number)], args.body!, args.attachments)).warning;
        await applyLabelsAndReviewers(args.number!, false);
        const issue = issueSummary(r, object(await call("GET", `/issues/${args.number}`)));
        return writeResult({ updated: true, issue, url: issue.url, ...(warning ? { attachmentWarning: warning } : {}) });
      }
      case "merge_pull_request": {
        ctx.assertCanMerge?.(r, args.number!);
        const checked = await checkGithubStackMerge(r, args.number!, ctx.stackCatalogs ?? [], (route) => call("GET", route), graphql);
        const checkedBase = checked.base;
        const expectedHead = args.expectedHeadSha ?? checked.headSha;
        if (checked.headSha && expectedHead !== checked.headSha) {
          throw new ForgeReadError("head_changed", `The pull request's head is no longer ${expectedHead}. Read it again before merging.`);
        }
        // Read the queue only when it can matter. A queue read that fails
        // never blocks a merge: GitHub itself refuses a direct merge past one.
        const readGate = async () => {
          providerRequests++;
          const gate = await this.mergeQueueGate(r, args.number!, ctx.signal).catch((error: unknown) => {
            if (ctx.signal?.aborted) throw error;
            return undefined;
          });
          if (gate) assertStackMergeBaseUnchanged(checkedBase, gate.baseRef);
          return gate;
        };
        const enqueue = async (gate: GithubMergeQueueGate) => {
          // Never a direct merge here, with or without bypass rights.
          if (!gate.open) throw new ForgeReadError("invalid_arguments", `Pull request #${args.number} is not open.`);
          if (gate.headSha && expectedHead && gate.headSha !== expectedHead) {
            throw new ForgeReadError("head_changed", `The pull request's head is no longer ${expectedHead}. Read it again before merging.`);
          }
          const url = `${repositoryUrl(r)}/pull/${args.number}`;
          const queued = (status: PrMergeQueueStatus | undefined, extra: Record<string, unknown>) => writeResult({
            merged: false, queued: true, number: args.number,
            mergeQueue: {
              state: status?.state ?? "queued",
              ...(status?.position ? { position: status.position } : {}),
              ...(gate.baseRef ? { baseRef: gate.baseRef } : {}),
              ...(describeMergeQueueState(status) ? { description: describeMergeQueueState(status) } : {}),
            },
            ...extra,
            url, nextStep: QUEUE_NEXT_STEP,
          });
          const result = await runGithubQueueMerge(gate, graphql, expectedHead);
          if (result.action === "already_queued") {
            return queued(result.status, { alreadyQueued: true, note: `The PR is already in the merge queue (${describeMergeQueueState(result.status) ?? "queued"}). Nothing was changed.` });
          }
          if (result.action === "auto_merge") {
            return queued({ kind: "merge_queue", state: "not_queued" }, { queued: false, autoMergeEnabled: true, note: queuedNote(gate.baseRef, true) });
          }
          return queued(result.status, { note: queuedNote(gate.baseRef, false) });
        };
        const method = args.method ?? ctx.defaultMergeMethod();
        // GitHub's own stacks merge only through its asynchronous merge, which
        // also takes a required merge queue. The order check refused any open
        // layer below, which that merge would land too.
        const mergeAsynchronously = async (stack: GithubNativeStack | undefined) => {
          const url = `${repositoryUrl(r)}/pull/${args.number}`;
          // The stack, with its members when they were read, for the agent to account for.
          const githubStack = stack ? { githubStack: stack } : {};
          const outcome = await runGithubAsyncMerge({
            number: args.number!, method, ...(expectedHead ? { sha: expectedHead } : {}),
            request: async (verb, route, body) => await call(verb, route, body),
            isAlreadyRequested: (error) => error instanceof ForgeReadError && error.code === "conflict",
            // Polls share the forge budget: the agent can watch the PR past this.
            signal: ctx.signal, deadlineMs: 20_000,
          }).catch((error: unknown) => {
            // A conflict that is no merge in progress: the head moved past expectedHeadSha.
            if (error instanceof ForgeReadError && error.code === "conflict") {
              throw new ForgeReadError("head_changed", `The pull request's head is no longer ${expectedHead}. Read it again before merging.`);
            }
            throw error;
          });
          if (outcome.status === "merged") {
            const above = githubStackLayersAboveNote(args.number!, stack);
            return writeResult({ merged: true, number: args.number, method, ...(outcome.sha ? { mergeCommitSha: str(outcome.sha, 64) } : {}), url, ...githubStack, ...(above ? { note: above } : {}) });
          }
          if (outcome.status === "enqueued") {
            noteMergeQueueRepository(r.host, r.owner, r.repo);
            return writeResult({ merged: false, queued: true, number: args.number, url, ...githubStack, note: queuedNote(checkedBase, false), nextStep: QUEUE_NEXT_STEP });
          }
          return writeResult({
            merged: false, pending: true, number: args.number, url, ...githubStack,
            ...(outcome.uuid ? { mergeRequestId: outcome.uuid } : {}),
            note: outcome.alreadyRequested
              ? "GitHub was already running a merge of this pull request. Nothing was changed."
              : "GitHub accepted the merge and had not finished it when this call returned.",
            nextStep: "watch_thread_pull_request with notifyOn [\"merged\"] wakes this thread when it lands.",
          });
        };
        if (checked.nativeStack) return await mergeAsynchronously(checked.nativeStack);
        // A repository never seen with a queue merges exactly as before.
        if (isMergeQueueRepository(r.host, r.owner, r.repo)) {
          const gate = await readGate();
          if (gate?.required) return await enqueue(gate);
        }
        await recheckDetachedMergeBase(checked, args.number!, (route) => call("GET", route));
        let result: Payload;
        try {
          result = object(await call("PUT", `/pulls/${args.number}/merge`, { merge_method: method, sha: expectedHead, ...(args.commitTitle ? { commit_title: args.commitTitle } : {}), ...(args.commitMessage !== undefined ? { commit_message: args.commitMessage } : {}) }));
        } catch (error) {
          // A stack GitHub formed after the order check read the pull request.
          if (error instanceof ForgeReadError && GITHUB_ASYNC_MERGE_REQUIRED.test(error.message)) {
            // Learned from the refusal: read the whole stack, so the decision and
            // the result account for every pull request in it.
            const recheck = await checkGithubStackMerge(r, args.number!, ctx.stackCatalogs ?? [], (route) => call("GET", route), graphql,
              undefined, { readLayers: true });
            assertStackMergeBaseUnchanged(checkedBase, recheck.base);
            if (expectedHead && recheck.headSha !== expectedHead) {
              throw new ForgeReadError("head_changed", `The pull request's head is no longer ${expectedHead}. Read it again before merging.`);
            }
            await recheckDetachedMergeBase(recheck, args.number!, (route) => call("GET", route));
            return await mergeAsynchronously(recheck.nativeStack);
          }
          if (error instanceof ForgeReadError && error.code === "conflict") throw new ForgeReadError("head_changed", `The pull request's head is no longer ${expectedHead}. Read it again before merging.`);
          // GitHub refused because the branch merges through a queue: learn
          // the repository and queue the PR instead.
          if (error instanceof ForgeReadError && mentionsMergeQueue(error.message)) {
            noteMergeQueueRepository(r.host, r.owner, r.repo);
            const gate = await readGate();
            if (gate?.required) return await enqueue(gate);
          }
          throw error;
        }
        return writeResult({ merged: result.merged === true, number: args.number, method, mergeCommitSha: str(result.sha, 64), message: str(result.message, 500), url: `${repositoryUrl(r)}/pull/${args.number}` });
      }
    }
  }
}
