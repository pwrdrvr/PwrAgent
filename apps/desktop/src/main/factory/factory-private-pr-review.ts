import { randomUUID } from "node:crypto";
import {
  evaluatePrivatePrReviewCoverage,
  factoryPrivatePrReviewId,
  normalizePrivatePrRepository,
  verifyPrivatePrReviewExecution,
} from "@pwragent/owner-core/factory-private-pr-review";
import { isFactoryProjectKey } from "@pwragent/shared/factory-federation";
import type {
  FactoryPrivatePrReviewModelEvidence,
  FactoryPrivatePrReviewRecord,
  FactoryPrivatePrReviewStatus,
} from "@pwragent/shared/factory-private-pr-review";
import type { FactoryReviewCoverageSummary } from "@pwragent/shared/factory-review-coverage";
import { isGitObjectId } from "@pwragent/shared/git-object-id";
import type { SqliteFactoryPrivatePrReviewStore } from "@pwragent/sqlite-storage/factory-private-pr-review-store";
import type { PinnedPrivatePrReview } from "../app-server/backend-registry-types";
import { runGitCommand } from "../app-server/git-executable";
import { parseGitHubRemote } from "../pr-status/git-remote";
import type { GithubPrLiveSnapshot } from "./factory-autopilot-live-pr";
import {
  samePrivatePrReviewTarget,
  type PrivatePrReviewSelectionResult,
} from "./factory-private-pr-review-selection";

export type PrivatePrReviewGitRunner = (
  cwd: string,
  args: string[],
  options?: { env?: NodeJS.ProcessEnv; timeout?: number },
) => Promise<{ stdout: string }>;

export class PrivatePrReviewStaleHeadError extends Error {
  constructor(
    readonly expectedHeadOid: string,
    readonly currentHeadOid: string,
  ) {
    super(
      `Pull request head moved from ${expectedHeadOid.slice(0, 7)} to ${currentHeadOid.slice(0, 7)}. Refresh before starting a private review.`,
    );
    this.name = "PrivatePrReviewStaleHeadError";
  }
}

export class PrivatePrReviewHeldError extends Error {
  constructor(
    readonly reason: string,
    readonly modelEvidence: FactoryPrivatePrReviewModelEvidence,
  ) {
    super(reason);
    this.name = "PrivatePrReviewHeldError";
  }
}

export interface PreparedPrivatePrRevision {
  repositoryPath: string;
  remote: string;
  headOid: string;
  baseOid: string;
  mergeBaseOid: string;
  /** Releases attempt-scoped temporary pin refs once the attempt ends or is rejected. */
  releasePins?: () => Promise<void>;
}

export interface FactoryPrivatePrReviewPorts {
  leaseHeld: () => boolean;
  resolveProjectPath: (projectKey: string) => Promise<string | undefined>;
  originMatches: (directory: string, repository: string) => Promise<boolean>;
  hasOwningThread: (params: { repository: string; prNumber: number }) => Promise<boolean> | boolean;
  readLivePrSnapshot: (params: { repository: string; prNumber: number }) => Promise<GithubPrLiveSnapshot | undefined>;
  prepareRevision?: (params: {
    projectPath: string;
    repository: string;
    prNumber: number;
    headOid: string;
    baseOid: string;
    attemptId?: string;
  }) => Promise<PreparedPrivatePrRevision>;
  /** Optional cleanup hook for deterministic attempt pin refs (e.g., after a process restart). */
  releasePins?: (params: { projectPath: string; attemptId: string }) => Promise<void>;
  verifyMergeBase?: (params: {
    projectPath: string;
    baseOid: string;
    headOid: string;
  }) => Promise<string | undefined>;
  /**
   * Resolves and verifies the project's authorized `review` role selection,
   * effort, account binding, and floor before start and again on dispatch.
   */
  selectReviewModel: (params: {
    projectKey: string;
    repository: string;
    prNumber: number;
  }) => Promise<PrivatePrReviewSelectionResult>;
  startReview: (pin: PinnedPrivatePrReview) => Promise<{ reviewThreadId: string; turnId: string }>;
  /** Optional check confirming whether a claimed turn is still live in the local review service. */
  isTurnAlive?: (reviewerThreadId: string, turnId?: string) => boolean;
  store: Pick<
    SqliteFactoryPrivatePrReviewStore,
    "read" | "readActiveForPr" | "listForPr" | "claim" | "observeStarted" | "observeSettled" | "observeRefused" | "abandon"
  >;
  runtimeId: string;
  now?: () => number;
  onSettled?: (params: {
    projectKey: string;
    repository: string;
    prNumber: number;
    headOid: string;
    record: FactoryPrivatePrReviewRecord | undefined;
  }) => void;
}

export type FactoryPrivatePrReviewStartRequest = {
  projectKey: string;
  repository: string;
  prNumber: number;
  expectedHeadSha?: string;
  /**
   * Explicitly acknowledge and close a specific uncertain/abandoned attempt ID
   * before claiming a new private review. Refused if the attempt is still live.
   */
  recoverUncertainAttemptId?: string;
};

export type FactoryPrivatePrReviewAbandonRequest = {
  projectKey: string;
  repository: string;
  prNumber: number;
  reviewAttemptId: string;
};

export type FactoryPrivatePrReviewAbandonResponse = {
  abandoned: boolean;
  record: FactoryPrivatePrReviewRecord;
};

export type FactoryPrivatePrReviewStartResponse =
  | {
    status: Exclude<FactoryPrivatePrReviewStatus, "stale_head" | "held">;
    record: FactoryPrivatePrReviewRecord;
  }
  | {
    status: "stale_head";
    expectedHeadSha: string;
    currentHeadOid: string;
    message: string;
  }
  | {
    status: "held";
    reason: string;
    modelEvidence: FactoryPrivatePrReviewModelEvidence;
  };

export type FactoryPrivatePrReviewStatusResponse = {
  projectKey: string;
  repository: string;
  prNumber: number;
  prUrl: string;
  attempts: FactoryPrivatePrReviewRecord[];
  active?: FactoryPrivatePrReviewRecord;
  latestValid?: FactoryPrivatePrReviewRecord;
  /** Observed live PR head SHA used for coverage evaluation, when GitHub confirmed it. */
  currentHeadOid?: string;
  /** Caller-supplied expected head SHA, surfaced separately from observed coverage. */
  expectedHeadSha?: string;
  /** True when both observed and expected heads are present and equal. */
  headMatchesExpected?: boolean;
  coversCurrentHead: boolean;
  openFindings: number;
  coverage?: FactoryReviewCoverageSummary;
};

function isolatedGitEnv(): NodeJS.ProcessEnv {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key)));
  return {
    ...env,
    LC_ALL: "C",
    LANGUAGE: "C",
    GIT_NO_LAZY_FETCH: "1",
    GIT_OPTIONAL_LOCKS: "0",
    GIT_NO_REPLACE_OBJECTS: "1",
    GIT_TERMINAL_PROMPT: "0",
  };
}

async function runIsolatedGit(
  runner: PrivatePrReviewGitRunner,
  cwd: string,
  args: string[],
  timeout = 15_000,
): Promise<string> {
  const result = await runner(cwd, ["-c", "core.hooksPath=/dev/null", ...args], {
    env: isolatedGitEnv(),
    timeout,
  });
  return result.stdout.trim();
}

async function verifyCommitObject(
  runner: PrivatePrReviewGitRunner,
  cwd: string,
  oid: string,
): Promise<boolean> {
  try {
    const resolved = await runIsolatedGit(runner, cwd, ["rev-parse", "--verify", `${oid}^{commit}`], 5_000);
    return resolved.toLowerCase() === oid.toLowerCase();
  } catch {
    return false;
  }
}

async function findMatchingGithubRemote(
  runner: PrivatePrReviewGitRunner,
  cwd: string,
  repository: string,
): Promise<string> {
  const normalized = normalizePrivatePrRepository(repository);
  const [owner = "", repo = ""] = normalized.split("/");
  const remotes = (await runIsolatedGit(runner, cwd, ["remote"], 5_000)).split(/\s+/).filter(Boolean);
  const ordered = remotes.includes("origin")
    ? ["origin", ...remotes.filter((name) => name !== "origin")]
    : remotes;
  for (const remote of ordered) {
    const urls = (await runIsolatedGit(runner, cwd, ["remote", "get-url", "--all", "--", remote], 5_000))
      .split(/\r?\n/)
      .filter(Boolean);
    if (urls.slice(0, 1).some((url) => {
      const parsed = parseGitHubRemote(url);
      return parsed?.host === "github.com"
        && parsed.owner.toLowerCase() === owner
        && parsed.repo.toLowerCase() === repo;
    })) {
      return remote;
    }
  }
  throw new Error("The selected local project has no GitHub remote matching the pull request repository.");
}

export async function verifyPrivatePrMergeBase(params: {
  projectPath: string;
  baseOid: string;
  headOid: string;
  runGit?: PrivatePrReviewGitRunner;
}): Promise<string | undefined> {
  const runner = params.runGit ?? runGitCommand;
  try {
    const mergeBase = (await runIsolatedGit(
      runner,
      params.projectPath,
      ["merge-base", "--all", params.baseOid, params.headOid],
      5_000,
    )).toLowerCase();
    return isGitObjectId(mergeBase) && mergeBase !== params.headOid.toLowerCase() ? mergeBase : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Fetches exact commit objects for a pull request (including ownerless fork PRs
 * via `refs/pull/<N>/head`) into the local repository object store without
 * checking out contributor code, creating a worktree, modifying branches,
 * writing `FETCH_HEAD`, or executing Git hooks.
 */
export async function releasePrivatePrReviewPins(params: {
  projectPath: string;
  attemptId: string;
  runGit?: PrivatePrReviewGitRunner;
}): Promise<void> {
  const runner = params.runGit ?? runGitCommand;
  const pinNamespace = `refs/pwragent/private-review-pin/${params.attemptId}`;
  for (const suffix of ["base", "head"]) {
    await runIsolatedGit(runner, params.projectPath, ["update-ref", "-d", `${pinNamespace}/${suffix}`], 5_000).catch(() => undefined);
  }
}

export async function prepareExactPrivatePrRevision(params: {
  projectPath: string;
  repository: string;
  prNumber: number;
  headOid: string;
  baseOid: string;
  attemptId?: string;
  runGit?: PrivatePrReviewGitRunner;
}): Promise<PreparedPrivatePrRevision> {
  const runner = params.runGit ?? runGitCommand;
  const headOid = params.headOid.trim().toLowerCase();
  const baseOid = params.baseOid.trim().toLowerCase();
  if (!isGitObjectId(headOid) || !isGitObjectId(baseOid) || headOid.length !== baseOid.length
    || /^0+$/.test(headOid) || /^0+$/.test(baseOid)) {
    throw new Error("Private PR review requires exact non-zero base and head commit SHAs.");
  }
  const remote = await findMatchingGithubRemote(runner, params.projectPath, params.repository);

  if (!await verifyCommitObject(runner, params.projectPath, baseOid)) {
    await runIsolatedGit(
      runner,
      params.projectPath,
      ["fetch", "--no-tags", "--no-write-fetch-head", "--", remote, baseOid],
    ).catch(() => undefined);
    if (!await verifyCommitObject(runner, params.projectPath, baseOid)) {
      throw new Error(`Base commit ${baseOid.slice(0, 10)} is unavailable after isolated fetch.`);
    }
  }

  // Always verify refs/pull/<N>/head into a temporary private ref first so a
  // force-pushed or advanced PR head is caught even when the old commit object
  // still exists in the remote object store, and so fork PRs fetch cleanly.
  const tempRef = `refs/pwragent/private-review-fetch/${randomUUID()}`;
  let fetchedViaPrRef = false;
  try {
    await runIsolatedGit(
      runner,
      params.projectPath,
      ["fetch", "--no-tags", "--no-write-fetch-head", "--", remote, `+refs/pull/${params.prNumber}/head:${tempRef}`],
    );
    fetchedViaPrRef = true;
    const fetchedOid = (await runIsolatedGit(
      runner,
      params.projectPath,
      ["rev-parse", "--verify", `${tempRef}^{commit}`],
      5_000,
    )).toLowerCase();
    if (fetchedOid !== headOid) {
      throw new PrivatePrReviewStaleHeadError(headOid, fetchedOid);
    }
  } catch (error) {
    if (error instanceof PrivatePrReviewStaleHeadError) throw error;
    // If refs/pull/<N>/head is unavailable on the remote, fall back to verifying
    // or fetching the exact commit object by SHA.
  } finally {
    await runIsolatedGit(runner, params.projectPath, ["update-ref", "-d", tempRef], 5_000).catch(() => undefined);
  }

  if (!fetchedViaPrRef && !await verifyCommitObject(runner, params.projectPath, headOid)) {
    await runIsolatedGit(
      runner,
      params.projectPath,
      ["fetch", "--no-tags", "--no-write-fetch-head", "--", remote, headOid],
    ).catch(() => undefined);
  }
  if (!await verifyCommitObject(runner, params.projectPath, headOid)) {
    throw new Error(`Pull request head commit ${headOid.slice(0, 10)} is unavailable after isolated fetch.`);
  }

  // Use attempt-scoped temporary pin refs keyed by attemptId so abandoned,
  // rejected, or settled attempts (even across process restarts) can clean up
  // deterministically without disturbing other queued/active reviews.
  const pinNamespace = `refs/pwragent/private-review-pin/${params.attemptId ?? randomUUID()}`;
  const pinRefs: Array<{ ref: string; sha: string }> = [
    { ref: `${pinNamespace}/base`, sha: baseOid },
    ...(headOid !== baseOid ? [{ ref: `${pinNamespace}/head`, sha: headOid }] : []),
  ];
  let released = false;
  const releasePins = async (): Promise<void> => {
    if (released) return;
    released = true;
    for (const entry of pinRefs) {
      await runIsolatedGit(runner, params.projectPath, ["update-ref", "-d", entry.ref], 5_000).catch(() => undefined);
    }
  };
  try {
    for (const entry of pinRefs) {
      await runIsolatedGit(runner, params.projectPath, ["update-ref", entry.ref, entry.sha], 5_000);
    }
    const mergeBaseOid = await verifyPrivatePrMergeBase({
      projectPath: params.projectPath,
      baseOid,
      headOid,
      runGit: runner,
    });
    if (!mergeBaseOid) {
      throw new Error("Private PR review requires a unique merge base with committed changes to review.");
    }
    return {
      repositoryPath: params.projectPath,
      remote,
      headOid,
      baseOid,
      mergeBaseOid,
      releasePins,
    };
  } catch (error) {
    await releasePins();
    throw error;
  }
}

function readCommand(input: Record<string, unknown>) {
  const { action, projectKey, repository, prNumber, expectedHeadSha, reviewAttemptId, recoverUncertainAttemptId } = input;
  const allowedKeys = new Set([
    "action",
    "projectKey",
    "repository",
    "prNumber",
    "expectedHeadSha",
    "reviewAttemptId",
    "recoverUncertainAttemptId",
  ]);
  if (
    (action !== "start" && action !== "status" && action !== "abandon")
    || typeof projectKey !== "string"
    || !isFactoryProjectKey(projectKey)
    || typeof repository !== "string"
    || !/^[a-z0-9_.-]+\/[a-z0-9_.-]+$/i.test(repository.trim())
    || typeof prNumber !== "number"
    || !Number.isSafeInteger(prNumber)
    || prNumber <= 0
    || (expectedHeadSha !== undefined
      && (typeof expectedHeadSha !== "string" || !isGitObjectId(expectedHeadSha) || /^0+$/.test(expectedHeadSha)))
    || (reviewAttemptId !== undefined && (typeof reviewAttemptId !== "string" || !reviewAttemptId.trim()))
    || (recoverUncertainAttemptId !== undefined && (typeof recoverUncertainAttemptId !== "string" || !recoverUncertainAttemptId.trim()))
    || (action === "abandon" && (typeof reviewAttemptId !== "string" || !reviewAttemptId.trim()))
    || Object.keys(input).some((key) => !allowedKeys.has(key))
  ) {
    throw new Error("Specify action (start, status, or abandon), registered projectKey, GitHub repository (owner/repo), positive prNumber, and valid optional attempt/head fields.");
  }
  return {
    action,
    projectKey,
    repository: repository.trim(),
    prNumber,
    ...(expectedHeadSha ? { expectedHeadSha: expectedHeadSha.toLowerCase() } : {}),
    ...(typeof reviewAttemptId === "string" && reviewAttemptId.trim() ? { reviewAttemptId: reviewAttemptId.trim() } : {}),
    ...(typeof recoverUncertainAttemptId === "string" && recoverUncertainAttemptId.trim()
      ? { recoverUncertainAttemptId: recoverUncertainAttemptId.trim() }
      : {}),
  };
}

/**
 * Operator-requested, private review-only owner service for pull requests with
 * no owning PwrAgent thread (such as external contributor fork PRs).
 *
 * Guarantees:
 * - Reviews the exact head commit in read-only isolation without checking out
 *   or running contributor code.
 * - Never attaches to an unrelated implementation thread or starts a worktree.
 * - Never enables repairs/auto-fix, posts to GitHub, approves, schedules, or merges.
 * - Deduplicates concurrent/repeated requests and fences changed heads.
 * - Persists settled coverage evidence only for valid, complete managed verdicts.
 */
export class FactoryPrivatePrReview {
  private readonly inFlightIds = new Set<string>();
  private readonly activePinReleases = new Map<string, () => Promise<void>>();
  private readonly pendingPinCleanups = new Set<Promise<void>>();

  constructor(private readonly ports: FactoryPrivatePrReviewPorts) {}

  private activeStatusFor(record: FactoryPrivatePrReviewRecord): "already_running" | "uncertain" {
    if (record.runtimeId !== this.ports.runtimeId) return "uncertain";
    if (this.inFlightIds.has(record.id)) return "already_running";
    if (!record.turnId) return "uncertain";
    if (this.ports.isTurnAlive && record.reviewerThreadId) {
      return this.ports.isTurnAlive(record.reviewerThreadId, record.turnId) ? "already_running" : "uncertain";
    }
    return "already_running";
  }

  private trackPinCleanup(promise: Promise<void>): Promise<void> {
    this.pendingPinCleanups.add(promise);
    const tracked = promise.catch(() => undefined).finally(() => {
      this.pendingPinCleanups.delete(promise);
    });
    return tracked;
  }

  private releaseAttemptPins(id: string): Promise<void> {
    const release = this.activePinReleases.get(id);
    if (!release) return Promise.resolve();
    this.activePinReleases.delete(id);
    return this.trackPinCleanup(release());
  }

  async waitForPendingPinCleanups(): Promise<void> {
    await Promise.all([...this.pendingPinCleanups].map((p) => p.catch(() => undefined)));
  }

  private now(): number {
    return this.ports.now?.() ?? Date.now();
  }

  listForPr(repository: string, prNumber: number): FactoryPrivatePrReviewRecord[] {
    return this.ports.store.listForPr(normalizePrivatePrRepository(repository), prNumber);
  }

  /**
   * Guarded operator recovery for an abandoned or uncertain active private
   * review claim (e.g., after a process restart or an unconfirmed dispatch).
   * Refuses to abandon an attempt that is currently live in this runtime.
   */
  async abandon(request: FactoryPrivatePrReviewAbandonRequest): Promise<FactoryPrivatePrReviewAbandonResponse> {
    if (!this.ports.leaseHeld()) {
      throw new Error("Private PR review recovery requires an active local Factory owner profile.");
    }
    const normalizedRepo = normalizePrivatePrRepository(request.repository);
    const existing = this.ports.store.read(request.reviewAttemptId);
    if (!existing || existing.repository !== normalizedRepo || existing.prNumber !== request.prNumber || existing.projectKey !== request.projectKey) {
      throw new Error(`Private review attempt ${request.reviewAttemptId} was not found for ${request.repository}#${request.prNumber}.`);
    }
    if (existing.result !== undefined) {
      return { abandoned: false, record: existing };
    }
    if (this.activeStatusFor(existing) === "already_running") {
      throw new Error(`Private review attempt ${existing.id} is still running in this runtime and cannot be abandoned.`);
    }
    const abandoned = this.ports.store.abandon(existing.id, this.now());
    if (this.activePinReleases.has(existing.id)) {
      await this.releaseAttemptPins(existing.id);
    } else {
      const projectPath = await this.ports.resolveProjectPath(existing.projectKey).catch(() => undefined);
      if (projectPath) {
        await (this.ports.releasePins ?? releasePrivatePrReviewPins)({
          projectPath,
          attemptId: existing.id,
        }).catch(() => undefined);
      }
    }
    const updated = this.ports.store.read(existing.id) ?? existing;
    return { abandoned, record: updated };
  }

  status(params: {
    projectKey: string;
    repository: string;
    prNumber: number;
    currentHeadOid?: string;
    expectedHeadSha?: string;
  }): FactoryPrivatePrReviewStatusResponse {
    const normalizedRepo = normalizePrivatePrRepository(params.repository);
    const prUrl = `https://github.com/${params.repository}/pull/${params.prNumber}`;
    const attempts = this.ports.store.listForPr(normalizedRepo, params.prNumber);
    const active = attempts.find((entry) => entry.result === undefined);
    const observedHead = params.currentHeadOid?.trim().toLowerCase() || undefined;
    const expectedHead = params.expectedHeadSha?.trim().toLowerCase() || undefined;
    const coverageResult = evaluatePrivatePrReviewCoverage(attempts, observedHead);
    return {
      projectKey: params.projectKey,
      repository: params.repository,
      prNumber: params.prNumber,
      prUrl,
      attempts,
      ...(active ? { active } : {}),
      ...(coverageResult.record ? { latestValid: coverageResult.record } : {}),
      ...(observedHead ? { currentHeadOid: observedHead } : {}),
      ...(expectedHead ? { expectedHeadSha: expectedHead, headMatchesExpected: observedHead === expectedHead } : {}),
      coversCurrentHead: coverageResult.coversExactHead,
      openFindings: coverageResult.openFindings,
      ...(coverageResult.coverage ? { coverage: coverageResult.coverage } : {}),
    };
  }

  async start(request: FactoryPrivatePrReviewStartRequest): Promise<FactoryPrivatePrReviewStartResponse> {
    const { ports } = this;
    if (!ports.leaseHeld()) {
      throw new Error("Private PR review requires an active local Factory owner profile.");
    }
    if (!isFactoryProjectKey(request.projectKey)) {
      throw new Error("Select a registered local Factory project.");
    }
    const projectPath = await ports.resolveProjectPath(request.projectKey);
    if (!projectPath) {
      throw new Error("The registered local Factory project is unavailable.");
    }
    if (!await ports.originMatches(projectPath, request.repository)) {
      throw new Error("The local project origin does not match the pull request repository.");
    }
    if (await ports.hasOwningThread({ repository: request.repository, prNumber: request.prNumber })) {
      throw new Error(`PR #${request.prNumber} already has an owning PwrAgent thread; review it in its owning thread instead.`);
    }

    const live = await ports.readLivePrSnapshot({
      repository: request.repository,
      prNumber: request.prNumber,
    });
    if (!live) {
      throw new Error(`GitHub could not confirm pull request #${request.prNumber} in ${request.repository}.`);
    }
    if (live.lifecycle !== "open") {
      throw new Error(`Pull request #${request.prNumber} is ${live.lifecycle} and cannot start a private review.`);
    }
    const headOid = live.headOid?.trim().toLowerCase();
    const baseOid = live.baseOid?.trim().toLowerCase();
    if (!headOid || !baseOid || !isGitObjectId(headOid) || !isGitObjectId(baseOid)
      || headOid.length !== baseOid.length || /^0+$/.test(headOid) || /^0+$/.test(baseOid)) {
      throw new Error(`GitHub did not supply exact base and head commits for PR #${request.prNumber}.`);
    }
    if (request.expectedHeadSha && headOid !== request.expectedHeadSha.trim().toLowerCase()) {
      return {
        status: "stale_head",
        expectedHeadSha: request.expectedHeadSha.trim().toLowerCase(),
        currentHeadOid: headOid,
        message: `Pull request #${request.prNumber} head moved from ${request.expectedHeadSha.slice(0, 7)} to ${headOid.slice(0, 7)}. Refresh before starting a private review.`,
      };
    }

    const normalizedRepo = normalizePrivatePrRepository(request.repository);
    const prUrl = `https://github.com/${request.repository}/pull/${request.prNumber}`;
    const isFork = live.isCrossRepository === true || live.firstParty === false;
    const id = factoryPrivatePrReviewId({
      projectKey: request.projectKey,
      repository: normalizedRepo,
      prNumber: request.prNumber,
      headOid,
      baseOid,
    });

    const recoverId = request.recoverUncertainAttemptId?.trim();
    if (recoverId) {
      await this.abandon({
        projectKey: request.projectKey,
        repository: request.repository,
        prNumber: request.prNumber,
        reviewAttemptId: recoverId,
      });
    }

    const existing = ports.store.read(id);
    if (existing) {
      if (existing.result === "clear" || existing.result === "findings") {
        return { status: "already_reviewed", record: existing };
      }
      if (existing.result === undefined) {
        return {
          status: this.activeStatusFor(existing),
          record: existing,
        };
      }
    }
    const activeForPr = ports.store.readActiveForPr(normalizedRepo, request.prNumber);
    if (activeForPr) {
      return {
        status: this.activeStatusFor(activeForPr),
        record: activeForPr,
      };
    }

    const selection = await ports.selectReviewModel({
      projectKey: request.projectKey,
      repository: request.repository,
      prNumber: request.prNumber,
    });
    if (!selection.ok) {
      return {
        status: "held",
        reason: selection.reason,
        modelEvidence: selection.evidence,
      };
    }

    let prepared: PreparedPrivatePrRevision;
    try {
      prepared = await (ports.prepareRevision ?? prepareExactPrivatePrRevision)({
        projectPath,
        repository: request.repository,
        prNumber: request.prNumber,
        headOid,
        baseOid,
        attemptId: id,
      });
    } catch (error) {
      if (error instanceof PrivatePrReviewStaleHeadError) {
        return {
          status: "stale_head",
          expectedHeadSha: error.expectedHeadOid,
          currentHeadOid: error.currentHeadOid,
          message: error.message,
        };
      }
      throw error;
    }

    if (!ports.leaseHeld()) {
      await prepared.releasePins?.().catch(() => undefined);
      throw new Error("The local Factory owner lease is no longer held.");
    }
    const baseEvidence: FactoryPrivatePrReviewModelEvidence = selection.evidence;
    const claimed = ports.store.claim({
      id,
      projectKey: request.projectKey,
      repository: normalizedRepo,
      prNumber: request.prNumber,
      prUrl,
      headOid,
      baseOid,
      mergeBaseOid: prepared.mergeBaseOid,
      isFork,
      runtimeId: ports.runtimeId,
      modelEvidence: baseEvidence,
      now: this.now(),
    });
    if (!claimed) {
      await prepared.releasePins?.().catch(() => undefined);
      const winner = ports.store.read(id) ?? ports.store.readActiveForPr(normalizedRepo, request.prNumber);
      if (winner) {
        if (winner.result === "clear" || winner.result === "findings") {
          return { status: "already_reviewed", record: winner };
        }
        if (winner.result === undefined) {
          return {
            status: this.activeStatusFor(winner),
            record: winner,
          };
        }
      }
      throw new Error(`PR #${request.prNumber} already has an active or uncertain private review.`);
    }

    if (prepared.releasePins) {
      this.activePinReleases.set(id, prepared.releasePins);
    }

    const [org = "", repo = ""] = request.repository.split("/");
    let readyToDispatch = false;
    this.inFlightIds.add(id);
    try {
      await ports.startReview({
        id,
        repository: request.repository,
        prNumber: request.prNumber,
        prUrl,
        isFork,
        model: selection.target.model,
        reasoningEffort: selection.target.reasoningEffort,
        modelEvidence: baseEvidence,
        context: {
          workspacePath: prepared.repositoryPath,
          repositoryPath: prepared.repositoryPath,
          baseCommit: prepared.mergeBaseOid,
          headCommit: headOid,
          ...(live.baseRefName ? { baseBranch: live.baseRefName } : {}),
          ...(live.headRefName ? { gitBranch: live.headRefName } : {}),
          pullRequest: {
            provider: "github.com",
            org,
            repo,
            number: request.prNumber,
            url: prUrl,
            ...(live.title ? { title: live.title } : {}),
          },
        },
        beforeTurn: async () => {
          if (!ports.leaseHeld()) {
            throw new Error("The local Factory owner lease is no longer held.");
          }
          if (!await ports.originMatches(prepared.repositoryPath, request.repository)) {
            throw new Error("The local project origin changed before the private review started.");
          }
          const rechecked = await ports.selectReviewModel({
            projectKey: request.projectKey,
            repository: request.repository,
            prNumber: request.prNumber,
          });
          if (!rechecked.ok) {
            throw new PrivatePrReviewHeldError(rechecked.reason, rechecked.evidence);
          }
          if (!samePrivatePrReviewTarget(selection.target, rechecked.target)) {
            const driftReason = "Authorized project review model, effort, account binding, or plan changed before dispatch. Refresh and retry.";
            throw new PrivatePrReviewHeldError(driftReason, {
              ...rechecked.evidence,
              selectionSource: "held",
              selectionReason: driftReason,
            });
          }
          const verifiedMergeBase = await (ports.verifyMergeBase ?? verifyPrivatePrMergeBase)({
            projectPath: prepared.repositoryPath,
            baseOid,
            headOid,
          });
          if (verifiedMergeBase !== prepared.mergeBaseOid) {
            throw new Error(`Pull request #${request.prNumber} merge base changed before the private review started.`);
          }
          const latest = await ports.readLivePrSnapshot({
            repository: request.repository,
            prNumber: request.prNumber,
          });
          if (!latest || latest.lifecycle !== "open" || !latest.headOid || !latest.baseOid) {
            throw new Error(`Pull request #${request.prNumber} is no longer open with verifiable commits.`);
          }
          const latestHead = latest.headOid.trim().toLowerCase();
          const latestBase = latest.baseOid.trim().toLowerCase();
          if (latestHead !== headOid) {
            throw new PrivatePrReviewStaleHeadError(headOid, latestHead);
          }
          if (latestBase !== baseOid) {
            throw new Error(`Pull request #${request.prNumber} base moved before the private review started.`);
          }
          // Re-verify ownership and lease immediately before crossing the provider
          // dispatch boundary so neither can change during Git/GitHub rechecks.
          if (await ports.hasOwningThread({ repository: request.repository, prNumber: request.prNumber })) {
            throw new Error(`PR #${request.prNumber} gained an owning thread before the private review started.`);
          }
          if (!ports.leaseHeld()) {
            throw new Error("The local Factory owner lease is no longer held.");
          }
          readyToDispatch = true;
        },
        onStarted: (reviewerThreadId, turnId, observed) => {
          const startedEvidence: FactoryPrivatePrReviewModelEvidence = {
            ...baseEvidence,
            ...(observed?.actualBackend ? { actualBackend: observed.actualBackend } : {}),
            ...(observed?.actualModel ? { actualModel: observed.actualModel } : {}),
            ...(observed?.actualEffort ? { actualEffort: observed.actualEffort } : {}),
          };
          ports.store.observeStarted(id, reviewerThreadId, turnId, this.now(), startedEvidence);
        },
        onSettled: (outcome) => {
          const settledEvidence: FactoryPrivatePrReviewModelEvidence = {
            ...baseEvidence,
            actualBackend: outcome.actualBackend,
            ...(outcome.actualModel ? { actualModel: outcome.actualModel } : {}),
            ...(outcome.actualEffort ? { actualEffort: outcome.actualEffort } : {}),
          };
          const executionCheck = outcome.result === "clear" || outcome.result === "findings"
            ? verifyPrivatePrReviewExecution({
                requestedBackend: selection.target.backend,
                requestedModel: selection.target.model,
                requestedEffort: selection.target.reasoningEffort,
                actualBackend: outcome.actualBackend,
                actualModel: outcome.actualModel,
                actualEffort: outcome.actualEffort,
              })
            : { ok: true as const };
          const persistedResult = executionCheck.ok ? outcome.result : "inconclusive";
          ports.store.observeSettled({
            id,
            reviewerThreadId: outcome.reviewerThreadId,
            turnId: outcome.turnId,
            result: persistedResult,
            ...(persistedResult === "findings"
              ? { findingCount: (outcome as Extract<typeof outcome, { result: "findings" }>).findingCount }
              : { findingCount: 0 }),
            modelEvidence: settledEvidence,
            now: this.now(),
          });
          this.releaseAttemptPins(id);
          ports.onSettled?.({
            projectKey: request.projectKey,
            repository: request.repository,
            prNumber: request.prNumber,
            headOid,
            record: ports.store.read(id),
          });
        },
      });
    } catch (error) {
      if (!readyToDispatch) {
        ports.store.observeRefused(
          id,
          this.now(),
          error instanceof PrivatePrReviewHeldError ? error.modelEvidence : baseEvidence,
        );
        await this.releaseAttemptPins(id);
      }
      if (error instanceof PrivatePrReviewHeldError) {
        return {
          status: "held",
          reason: error.reason,
          modelEvidence: error.modelEvidence,
        };
      }
      if (error instanceof PrivatePrReviewStaleHeadError) {
        return {
          status: "stale_head",
          expectedHeadSha: error.expectedHeadOid,
          currentHeadOid: error.currentHeadOid,
          message: error.message,
        };
      }
      if (readyToDispatch) {
        const current = ports.store.read(id);
        if (current) {
          return {
            status: current.result ?? (current.turnId ? "started" : "uncertain"),
            record: current,
          };
        }
      }
      throw error;
    } finally {
      this.inFlightIds.delete(id);
    }

    const recorded = ports.store.read(id);
    if (!recorded) {
      throw new Error("Private PR review receipt could not be read after start.");
    }
    return {
      status: recorded.result ?? "started",
      record: recorded,
    };
  }

  /** Local operator transport entrypoint (`factory-private-pr-review`). */
  async command(params: Record<string, unknown>) {
    const parsed = readCommand(params);
    if (parsed.action === "abandon") {
      return this.abandon({
        projectKey: parsed.projectKey,
        repository: parsed.repository,
        prNumber: parsed.prNumber,
        reviewAttemptId: parsed.reviewAttemptId!,
      });
    }
    if (parsed.action === "status") {
      const live = await this.ports.readLivePrSnapshot({
        repository: parsed.repository,
        prNumber: parsed.prNumber,
      }).catch(() => undefined);
      return this.status({
        projectKey: parsed.projectKey,
        repository: parsed.repository,
        prNumber: parsed.prNumber,
        currentHeadOid: live?.headOid,
        ...(parsed.expectedHeadSha ? { expectedHeadSha: parsed.expectedHeadSha } : {}),
      });
    }
    return this.start({
      projectKey: parsed.projectKey,
      repository: parsed.repository,
      prNumber: parsed.prNumber,
      ...(parsed.expectedHeadSha ? { expectedHeadSha: parsed.expectedHeadSha } : {}),
      ...(parsed.recoverUncertainAttemptId ? { recoverUncertainAttemptId: parsed.recoverUncertainAttemptId } : {}),
    });
  }
}
