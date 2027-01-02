import { createHash } from "node:crypto";
import { readdir, readFile, realpath, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { isNavigationThreadRunning, pullRequestMatchesRepositoryKey, type NavigationThreadSummary, type PrSummary } from "@pwragent/shared/contracts/navigation";
import type { AppServerBackendKind, AppServerSkillSummary } from "@pwragent/shared/contracts/normalized-app-server";
import { isGitObjectId } from "@pwragent/shared/git-object-id";
import { resolveLandedPullRequest } from "@pwragent/shared/landed-pull-request";
import { buildThreadUrl } from "@pwragent/shared/contracts/thread-link";
import type { ThreadReview } from "@pwragent/shared/contracts/thread-reviews";
import type { ThreadTodo } from "@pwragent/shared/contracts/thread-todos";
import type { FactoryAutopilotMode } from "@pwragent/shared/factory-autopilot";
import { normalizeCanonicalRepositoryKey } from "@pwragent/shared/factory-federation";
import {
  extractLinearIssueReferences,
  extractLocalGithubIssueReferences,
  type FactoryRepoThread,
} from "@pwragent/owner-core/factory-delivery-ownership";
import {
  isHandoffDirectory,
  normalizeWorktreePathForComparison,
  readCurrentGitBranch,
} from "../app-server/linked-directory-identity";
import {
  evaluateFactoryPostMergeContinuation,
  selectLatestMergedContinuationPr,
  summarizeThreadContinuationPlan,
  type FactoryThreadContinuationRecord,
} from "@pwragent/shared/factory-continuation";
import { formatFactoryHarnessLabel } from "@pwragent/shared/factory-projection";
import {
  BUILTIN_PR_LATE_WORKFLOW_ID,
  FACTORY_PEER_LOCAL_ITEMS_LIMIT,
  type FactoryPeerLocalItemsResponse,
  factoryWorkflowPolicyKey,
  dedupeProjectSkills,
  deriveLocalPrePrPlan,
  disposeLocalThread,
  formatWorkflowBadgeChecklist,
  isFactoryLocalThread,
  factoryOpenPrAuthority,
  resolveEffectiveProjectWorkflow,
  resolveStepPromptText,
  resolveWorkflowPromptSkills,
  type FactoryLocalGitSummary,
  type FactoryLocalLandingMethod,
  type FactoryLocalItem,
  type FactoryLocalReviewState,
  type FactoryLaunchUxActionState,
  type FactoryProjectSkillCatalogEntry,
  type FactoryProjectSkillsResponse,
  type FactorySkillOriginKind,
  type FactoryStoppedTurn,
  type FactoryWorkflowLibrarySnapshot,
  type FactoryWorkflowRun,
  type FactoryWorkflowStep,
} from "@pwragent/shared/factory-workflow";
import {
  abortCheckoutRebase,
  commitCheckoutOnly,
  defaultThreadGitRunner,
  type ThreadGitRunner,
} from "../app-server/thread-git-actions";
import { isAcceptableBranchName } from "../app-server/thread-git-action-rules";
import { readFactoryContinuationWorktreeHead, type FactoryContinuationWorktreeHead } from "./factory-continuation-worktree-head";
import { readFactoryDeliveryRemote } from "./factory-branch-evidence";
import { localDeliveryGit, readLocalDeliveryGitSummary } from "./factory-local-delivery";
import type { ForgeCiClient } from "../pr-status/forge-ci-client";
import { ForgeReadError } from "../pr-status/forge-tool-contract";
import type { GitHubRepoRef } from "../pr-status/git-remote";

const SKILL_SCAN_TIMEOUT_MS = 3_000;
const FRONTMATTER_NAME_RE = /^name:\s*(.+)$/m;
const FRONTMATTER_DESC_RE = /^description:\s*(.+)$/m;

function stripFrontmatterQuotes(value: string): string {
  const trimmed = value.trim();
  if ((trimmed.startsWith("\"") && trimmed.endsWith("\"")) || (trimmed.startsWith("'") && trimmed.endsWith("'"))) {
    return trimmed.slice(1, -1).trim();
  }
  return trimmed;
}

function normalizeSkillPath(rawPath: string | undefined, projectPath: string): {
  displayPath?: string;
  origin: FactorySkillOriginKind;
} {
  const trimmed = rawPath?.trim();
  if (!trimmed) return { origin: "builtin" };
  const resolved = path.resolve(trimmed);
  const repoRoot = path.resolve(projectPath);
  const rel = path.relative(repoRoot, resolved);
  if (rel && !rel.startsWith("..") && !path.isAbsolute(rel)) {
    return {
      displayPath: rel.replace(/\\/g, "/"),
      origin: "repo",
    };
  }
  const home = os.homedir();
  if (home) {
    const homeRel = path.relative(path.resolve(home), resolved);
    if (homeRel && !homeRel.startsWith("..") && !path.isAbsolute(homeRel)) {
      return {
        displayPath: `~/${homeRel.replace(/\\/g, "/")}`,
        origin: "user",
      };
    }
  }
  return {
    displayPath: trimmed,
    origin: "user",
  };
}

function classifySkillOrigin(skill: AppServerSkillSummary, projectPath: string): {
  displayPath?: string;
  origin: FactorySkillOriginKind;
} {
  const fromPath = normalizeSkillPath(skill.path, projectPath);
  if (fromPath.origin === "repo") return fromPath;
  const scope = skill.scope?.toLowerCase();
  if (scope === "repo" || scope === "project" || scope === "repository") {
    return { displayPath: fromPath.displayPath, origin: "repo" };
  }
  if (scope === "system" || scope === "builtin" || scope === "bundled" || !skill.path) {
    return { displayPath: fromPath.displayPath, origin: "builtin" };
  }
  return fromPath;
}

async function scanRepoSkillDirectory(
  projectPath: string,
  relativeRoot: string,
): Promise<FactoryProjectSkillCatalogEntry[]> {
  const root = path.join(projectPath, relativeRoot);
  let dirents;
  try {
    dirents = await readdir(root, { withFileTypes: true });
  } catch {
    return [];
  }
  const entries: FactoryProjectSkillCatalogEntry[] = [];
  for (const dirent of dirents) {
    if (!dirent.isDirectory() && !dirent.isSymbolicLink()) continue;
    const skillFile = path.join(root, dirent.name, "SKILL.md");
    let raw: string;
    try {
      raw = await readFile(skillFile, "utf8");
    } catch {
      continue;
    }
    const frontmatterMatch = /^---\r?\n([\s\S]*?)\r?\n---/.exec(raw);
    const fm = frontmatterMatch?.[1] ?? "";
    const nameMatch = FRONTMATTER_NAME_RE.exec(fm);
    const descMatch = FRONTMATTER_DESC_RE.exec(fm);
    const name = nameMatch ? stripFrontmatterQuotes(nameMatch[1]!) : dirent.name;
    const description = descMatch ? stripFrontmatterQuotes(descMatch[1]!) : undefined;
    entries.push({
      harness: "",
      name,
      ...(description ? { description } : {}),
      path: `${relativeRoot}/${dirent.name}/SKILL.md`,
      origin: "repo",
      enabled: true,
    });
  }
  return entries;
}

export async function readFactoryRepoSkills(projectPath: string): Promise<FactoryProjectSkillCatalogEntry[]> {
  const roots = [".agents/skills", ".claude/skills"];
  return (await Promise.all(roots.map((root) => scanRepoSkillDirectory(projectPath, root)))).flat();
}

export interface FactoryProjectSkillsPorts {
  listBackendSkills: (backend: AppServerBackendKind, cwd: string) => Promise<AppServerSkillSummary[]>;
  configuredHarnesses: () => AppServerBackendKind[];
}

export async function collectFactoryProjectSkills(
  ports: FactoryProjectSkillsPorts,
  projectKey: string,
  projectPath: string,
): Promise<FactoryProjectSkillsResponse> {
  const configuredHarnesses = ports.configuredHarnesses();
  const entries: FactoryProjectSkillCatalogEntry[] = [];

  const [repoSkills, ...backendResults] = await Promise.all([
    readFactoryRepoSkills(projectPath),
    ...configuredHarnesses.map(async (harness) => {
      try {
        const list = await Promise.race([
          ports.listBackendSkills(harness, projectPath),
          new Promise<AppServerSkillSummary[]>((resolve) =>
            setTimeout(() => resolve([]), SKILL_SCAN_TIMEOUT_MS),
          ),
        ]);
        return { harness, list };
      } catch {
        return { harness, list: [] as AppServerSkillSummary[] };
      }
    }),
  ]);

  entries.push(...repoSkills);
  for (const { harness, list } of backendResults) {
    for (const skill of list) {
      const { displayPath, origin } = classifySkillOrigin(skill, projectPath);
      entries.push({
        harness,
        name: skill.name,
        ...(skill.description ? { description: skill.description } : {}),
        ...(displayPath ? { path: displayPath } : {}),
        origin,
        enabled: skill.enabled,
        mentionOnly: skill.mentionOnly,
      });
    }
  }

  return {
    projectKey,
    configuredHarnesses,
    skills: dedupeProjectSkills(entries, configuredHarnesses),
    auditCatalog: Object.fromEntries(backendResults.map(({ harness, list }) => [
      harness, list.filter(skill => skill.enabled !== false && (!skill.mentionOnly || skill.path)).map(skill => skill.name),
    ])),
  };
}

export interface FactoryLocalItemsPorts {
  listThreads: () => Promise<readonly NavigationThreadSummary[]> | readonly NavigationThreadSummary[];
  hasActiveTurn: (identity: { backend: AppServerBackendKind; threadId: string }) => boolean;
  /** The owner's last observation, unless the operator accepted that turn. Never reads the thread. */
  stoppedTurn?: (identity: { backend: AppServerBackendKind; threadId: string }) => FactoryStoppedTurn | undefined;
  isLiveReviewRunning: (identity: { backend: AppServerBackendKind; threadId: string }) => boolean;
  iterateThreadReviews: (identity: { backend: AppServerBackendKind; threadId: string }) => Iterable<ThreadReview>;
  readWorkflowRun: (backend: AppServerBackendKind, threadId: string) => FactoryWorkflowRun | undefined;
  readWorkflowLibrary: () => FactoryWorkflowLibrarySnapshot;
  readProjectAutopilotMode: (projectKey: string) => FactoryAutopilotMode;
  readProjectAutoContinueAfterMerge?: (projectKey: string) => boolean;
  readContinuationRecord?: (backend: AppServerBackendKind, threadId: string) => FactoryThreadContinuationRecord | undefined;
  listOpenThreadTodos?: (identity: { backend: AppServerBackendKind; threadId: string }) => readonly ThreadTodo[];
  readRepoWorkflow?: (projectKey: string) => { name?: string; steps: FactoryWorkflowStep[] } | undefined;
  /** Reuse the owner scheduler's observation for this exact checkout, base and head.
   * Missing evidence is a hold, never permission to use the editor's merge base. */
  readLaunchBase?: (cwd: string, projectKey: string, baseBranch: string, headOid: string) => Promise<{
    baseTipCommit: string;
    baseAheadCommitCount: number;
    baseBehindCommitCount: number;
  } | undefined>;
  readDeliveryRemoteName?: (cwd: string, projectKey: string) => Promise<string | undefined> | string | undefined;
  readDeliveryBaseBranch?: (projectKey: string) => string | undefined;
  localBaseRef?: (projectKey: string) => string | undefined;
  isLocalOnly?: (projectKey: string) => boolean;
  readLandingWarning?: (projectKey: string, baseRef: string) => Promise<string | undefined>;
  projectLabel: (projectKey: string) => string;
  repositoryKey?: (projectKey: string) => string | undefined;
  /** Synchronous owner cache read after Git and base inspection have yielded. */
  currentPullRequests?: (thread: NavigationThreadSummary) => readonly PrSummary[];
  reconcilePublication?: (thread: NavigationThreadSummary) => boolean;
  /** Synchronous check for persisted local PR Late UX state (restarted baseline or active UX child). */
  hasUxState?: (workspace: Pick<FactoryLocalItem, "backend" | "threadId" | "branch" | "worktreePath">) => boolean;
  /** Read-only local PR Late UX evidence inspection for the owner UI. Never mutates state or launches work. */
  inspectUx?: (item: FactoryLocalItem) => Promise<FactoryLaunchUxActionState | undefined>;
  /** Optional pre-probed local checkout observation (e.g. from launch discovery). */
  readCheckoutHead?: (cwd: string) => Promise<FactoryContinuationWorktreeHead | undefined> | FactoryContinuationWorktreeHead | undefined;
  /** Resolves real git HEAD OID for a local checkout (defaults to `git rev-parse HEAD`). */
  readHeadOid?: (cwd: string) => Promise<string | undefined> | string | undefined;
  git?: ThreadGitRunner;
  now?: () => number;
}

const HEAD_READ_TIMEOUT_MS = 5_000;
const HEAD_READ_CONCURRENCY = 4;

export function canonicalCheckoutPathKey(value: string): string {
  const normalized = normalizeWorktreePathForComparison(value);
  return normalized.replace(/[\\/]+$/, "") || normalized;
}

async function readGitCheckoutCommonDirFs(directory: string): Promise<string | undefined> {
  const realDir = await realpath(directory).catch(() => undefined);
  if (!realDir) return undefined;
  const dotGit = path.join(realDir, ".git");
  const dotGitInfo = await stat(dotGit).catch(() => undefined);
  if (!dotGitInfo) return undefined;
  if (dotGitInfo.isDirectory()) {
    return await realpath(dotGit).catch(() => undefined);
  }
  if (!dotGitInfo.isFile() || dotGitInfo.size > 4096) return undefined;
  const link = await readFile(dotGit, "utf8").catch(() => undefined);
  const match = link ? /^gitdir:\s*([^\r\n]+)\r?\n?$/.exec(link) : undefined;
  if (!match) return undefined;
  const gitDir = path.resolve(realDir, match[1]!.trim());
  const gitDirInfo = await stat(gitDir).catch(() => undefined);
  if (!gitDirInfo?.isDirectory()) return undefined;
  const commondirFile = path.join(gitDir, "commondir");
  const commondirInfo = await stat(commondirFile).catch(() => undefined);
  if (commondirInfo?.isFile() && commondirInfo.size <= 4096) {
    const raw = await readFile(commondirFile, "utf8").catch(() => undefined);
    const trimmed = raw?.trim();
    if (!trimmed || /[\r\n]/.test(trimmed)) return undefined;
    return await realpath(path.resolve(gitDir, trimmed)).catch(() => undefined);
  }
  return await realpath(gitDir).catch(() => undefined);
}

/**
 * Validates that `checkoutPath` is a real Git checkout toplevel belonging to
 * the same Git repository (`git-common-dir`) as `projectPath`, using filesystem
 * `.git` / `commondir` pointers with zero Git subprocesses.
 */
export async function verifyLocalCheckoutBelongsToProject(
  projectPath: string,
  checkoutPath: string,
  commonDirCache?: Map<string, Promise<string | undefined>>,
): Promise<boolean> {
  const readCommon = (dir: string) => {
    const key = canonicalCheckoutPathKey(dir);
    let pending = commonDirCache?.get(key);
    if (!pending) {
      pending = readGitCheckoutCommonDirFs(dir);
      commonDirCache?.set(key, pending);
    }
    return pending;
  };
  const [projectCommon, checkoutCommon] = await Promise.all([
    readCommon(projectPath),
    readCommon(checkoutPath),
  ]);
  return Boolean(projectCommon && checkoutCommon && projectCommon === checkoutCommon);
}

function resolveFactoryPrimaryDirectory(
  thread: NavigationThreadSummary,
  isRemote: boolean,
): NavigationThreadSummary["linkedDirectories"][number] | undefined {
  const turnCwd = !isRemote ? (thread as FactoryOwnershipThreadSummary).factoryTurnCwd?.trim() : undefined;
  if (turnCwd) {
    const normalizedTurnCwd = canonicalCheckoutPathKey(turnCwd);
    const matched = thread.linkedDirectories.find(
      (dir) => canonicalCheckoutPathKey(dir.worktreePath ?? dir.path) === normalizedTurnCwd,
    );
    if (matched) return matched;
  }
  return thread.linkedDirectories[0];
}

async function readCheckoutHeadOid(
  cwd: string,
  ports: Pick<FactoryLocalItemsPorts, "readHeadOid" | "git">,
): Promise<string | undefined> {
  try {
    if (ports.readHeadOid) {
      const value = (await ports.readHeadOid(cwd))?.trim();
      return value || undefined;
    }
    const git = ports.git ?? defaultThreadGitRunner;
    const value = (await git(cwd, ["rev-parse", "HEAD"], { timeoutMs: HEAD_READ_TIMEOUT_MS })).trim();
    return /^[0-9a-f]{7,64}$/i.test(value) ? value : undefined;
  } catch {
    return undefined;
  }
}

export interface ReconcileSettledWorkflowRunInput {
  run: FactoryWorkflowRun;
  steps: readonly FactoryWorkflowStep[];
  headOid?: string;
  agentRunning: boolean;
  review: FactoryLocalReviewState;
  git: FactoryLocalGitSummary;
  turnFailed?: { message?: string };
  now: number;
}

/**
 * Pure settlement transition for an in-flight `run.running` step once its turn/review
 * finishes. Always clears `run.running` when settled, and only records `done` when the
 * step's actual post-conditions hold (never blindly marking dirty commits, open-finding
 * reviews, conflicted/behind rebases, or failed turns as done).
 */
export function reconcileSettledWorkflowRun(
  input: ReconcileSettledWorkflowRunInput,
): { run: FactoryWorkflowRun; changed: boolean } {
  const { run, steps, headOid, agentRunning, review, git, turnFailed, now } = input;
  if (!run.running || run.running.claim || run.running.manualActionId || agentRunning || review.status === "running") {
    return { run, changed: false };
  }

  const runningStep = steps.find((step) => step.id === run.running!.stepId);
  const appendLog = (
    base: FactoryWorkflowRun,
    entry: Omit<NonNullable<FactoryWorkflowRun["log"]>[number], "at">,
  ): FactoryWorkflowRun => ({
    ...base,
    log: [...(base.log ?? []), { ...entry, at: now }].slice(-24),
    updatedAt: now,
  });

  if (!runningStep) {
    return {
      run: { ...run, running: undefined, updatedAt: now },
      changed: true,
    };
  }

  if (turnFailed) {
    const reason = turnFailed.message?.trim() || `${runningStep.label} did not finish cleanly.`;
    return {
      run: appendLog(
        {
          ...run,
          running: undefined,
          failed: { stepId: runningStep.id, ...(headOid ? { headOid } : {}), reason, at: now },
        },
        { stepId: runningStep.id, stepLabel: runningStep.label, event: "failed", headOid, detail: reason },
      ),
      changed: true,
    };
  }

  const recordDone = (doneHeadOid: string, includeBadge: boolean): { run: FactoryWorkflowRun; changed: boolean } => {
    const doneEntry = {
      stepId: runningStep.id,
      headOid: doneHeadOid,
      at: now,
      ...(includeBadge && runningStep.badge ? { badge: runningStep.badge } : {}),
    };
    return {
      run: appendLog(
        {
          ...run,
          running: undefined,
          failed: undefined,
          done: [...run.done.filter((entry) => entry.stepId !== runningStep.id), doneEntry],
        },
        { stepId: runningStep.id, stepLabel: runningStep.label, event: "passed", headOid: doneHeadOid },
      ),
      changed: true,
    };
  };

  if (runningStep.kind === "commit") {
    const isClean = git.dirtyFiles + git.untrackedFiles === 0;
    if (isClean && headOid) {
      return recordDone(headOid, false);
    }
    return {
      run: { ...run, running: undefined, updatedAt: now },
      changed: true,
    };
  }

  if (runningStep.kind === "review") {
    const reviewHead = review.headOid ?? headOid;
    if (review.status === "clean" && reviewHead) {
      return recordDone(reviewHead, true);
    }
    // Open findings or dismissed/absent review: clear `running` so findings surface immediately.
    return {
      run: { ...run, running: undefined, updatedAt: now },
      changed: true,
    };
  }

  if (runningStep.kind === "rebase") {
    if (git.rebaseInProgress || (git.conflictedFiles && git.conflictedFiles.length > 0)) {
      const reason = "Rebase left conflicts that need resolution.";
      return {
        run: appendLog(
          {
            ...run,
            running: undefined,
            failed: { stepId: runningStep.id, ...(headOid ? { headOid } : {}), reason, at: now },
          },
          { stepId: runningStep.id, stepLabel: runningStep.label, event: "failed", headOid, detail: reason },
        ),
        changed: true,
      };
    }
    const stillBehind = Boolean(git.isBehindBase) || (git.baseBehindCommitCount ?? 0) > 0;
    if (!stillBehind && headOid) {
      return recordDone(headOid, true);
    }
    return {
      run: { ...run, running: undefined, updatedAt: now },
      changed: true,
    };
  }

  if (runningStep.kind === "prompt") {
    if (headOid) {
      return recordDone(headOid, true);
    }
    return {
      run: { ...run, running: undefined, updatedAt: now },
      changed: true,
    };
  }

  // `open_pr` or any unknown step: clear `running`.
  return {
    run: { ...run, running: undefined, updatedAt: now },
    changed: true,
  };
}

export interface SettleFactoryWorkflowRunPorts extends FactoryLocalItemsPorts {
  saveWorkflowRun: (run: FactoryWorkflowRun) => void;
}

/**
 * Event-driven settlement write called on turn/review completion.
 * Exits immediately with zero Git or SQLite work when no step is `running`.
 */
export async function settleFactoryWorkflowRun(
  ports: SettleFactoryWorkflowRunPorts,
  identity: { backend: AppServerBackendKind; threadId: string },
  options?: { turnFailed?: { message?: string } },
): Promise<boolean> {
  const existingRun = ports.readWorkflowRun(identity.backend, identity.threadId);
  if (!existingRun?.running) return false;

  const now = ports.now?.() ?? Date.now();
  const threads = await ports.listThreads();
  const thread = threads.find((candidate) => candidate.source === identity.backend && candidate.id === identity.threadId);
  if (!thread) return false;
  if (thread.federation?.ref.target.scope === "remote") return false;

  const primaryDir = thread.linkedDirectories[0];
  const projectKey = normalizeFactoryLocalProjectKey(thread);
  if (!projectKey || !primaryDir) return false;

  const agentRunning = ports.hasActiveTurn(identity)
    || thread.threadStatus === "active"
    || thread.hasActiveSubAgent === true
    || thread.hasBackgroundTasks === true;
  const review = summarizeThreadReview(
    ports.iterateThreadReviews(identity),
    ports.isLiveReviewRunning(identity),
  );
  if (agentRunning || review.status === "running") return false;

  const library = ports.readWorkflowLibrary();
  const effectiveWorkflow = resolveEffectiveProjectWorkflow(
    projectKey,
    library,
    ports.readRepoWorkflow?.(projectKey),
    ports.isLocalOnly?.(projectKey),
  );
  const gitState = thread.gitWorkingState;
  const headOid = await readCheckoutHeadOid(primaryDir.worktreePath ?? primaryDir.path, ports);
  const gitSummary: FactoryLocalGitSummary = {
    dirtyFiles: gitState?.dirtyFiles ?? 0,
    dirtyAdditions: gitState?.dirtyAdditions ?? 0,
    dirtyDeletions: gitState?.dirtyDeletions ?? 0,
    untrackedFiles: gitState?.untrackedFiles ?? 0,
    unpushedCommits: gitState?.unpushedCommits ?? 0,
    ...(gitState?.baseAheadCommitCount !== undefined ? { baseAheadCommitCount: gitState.baseAheadCommitCount } : {}),
    ...(gitState?.baseBehindCommitCount !== undefined ? { baseBehindCommitCount: gitState.baseBehindCommitCount } : {}),
    ...(gitState?.isBehindBase !== undefined ? { isBehindBase: gitState.isBehindBase } : {}),
  };

  const { run: reconciled, changed } = reconcileSettledWorkflowRun({
    run: existingRun,
    steps: effectiveWorkflow.steps,
    headOid,
    agentRunning: false,
    review,
    git: gitSummary,
    turnFailed: options?.turnFailed,
    now,
  });
  if (!changed) return false;
  ports.saveWorkflowRun(reconciled);
  return true;
}

function summarizeThreadReview(
  reviews: Iterable<ThreadReview>,
  liveRunning: boolean,
): FactoryLocalReviewState {
  if (liveRunning) {
    return { status: "running", open: 0, rounds: 0 };
  }
  let latest: ThreadReview | undefined;
  let rounds = 0;
  for (const review of reviews) {
    rounds++;
    if (!latest || review.updatedAt > latest.updatedAt) {
      latest = review;
    }
  }
  if (!latest) return { status: "none", open: 0, rounds: 0 };
  const openItems = latest.items.filter((item) => item.status === "open");
  const headOid = latest.fixedThroughCommit ?? latest.context?.headCommit;
  if (latest.couldNotRun || latest.status === "dismissed") {
    return { status: "none", open: 0, rounds, ...(headOid ? { headOid } : {}) };
  }
  if (openItems.length > 0 && latest.status === "open") {
    return {
      status: "open",
      open: openItems.length,
      rounds,
      ...(headOid ? { headOid } : {}),
      reviewId: latest.id,
      findings: openItems.slice(0, 12).map((item) => ({
        id: item.id,
        title: item.title,
        ...(item.priority !== undefined ? { priority: item.priority } : {}),
      })),
    };
  }
  return {
    status: "clean",
    open: 0,
    rounds,
    ...(headOid ? { headOid } : {}),
    ...(latest.context?.headCommit ? { reviewedHeadOid: latest.context.headCommit } : {}),
    ...(latest.context?.baseCommit ? { baseOid: latest.context.baseCommit } : {}),
    reviewId: latest.id,
  };
}

function isOpenPr(pr: PrSummary): boolean {
  return pr.lifecycleState === "open" || (pr.lifecycleState === undefined && pr.state !== "merged" && pr.state !== "closed");
}

export function threadHasOpenPr(thread: NavigationThreadSummary): boolean {
  return thread.prs?.some(isOpenPr) ?? false;
}

/** Attachment provenance is per checkout. A shared Git object database or a
 * thread with several directories is not proof of publication in this one. */
function checkoutPullRequests(
  worktree: string,
  repository: string | undefined,
  prs: readonly PrSummary[],
): PrSummary[] {
  if (!prs.length) return [];
  const cwd = normalizeWorktreePathForComparison(worktree);
  const repo = normalizeCanonicalRepositoryKey(repository);
  return prs.filter((pr) => {
    if (pr.linkedDirectoryPaths?.length
      && !pr.linkedDirectoryPaths.some((value) => normalizeWorktreePathForComparison(value) === cwd)) return false;
    return !repo || pullRequestMatchesRepositoryKey(pr, repo);
  });
}

function sameBranch(pr: PrSummary, branch?: string): boolean {
  return !branch || branch === "HEAD" || !pr.headRefName || branch === pr.headRefName;
}

function openOnCheckout(pr: PrSummary, branch: string | undefined, head: string | undefined): boolean {
  if (!isOpenPr(pr)) return false;
  if ((!branch || branch === "HEAD") && pr.headSha && head) return pr.headSha.toLowerCase() === head.toLowerCase();
  return sameBranch(pr, branch);
}

function mergedCheckout(pr: PrSummary, head: string | undefined): boolean {
  const oid = head?.toLowerCase();
  if (!oid || !isGitObjectId(oid)) return false;
  return (pr.lifecycleState ?? pr.state) === "merged"
    && (pr.headSha?.toLowerCase() === oid || pr.commitShas?.some((sha) => sha.toLowerCase() === oid) === true);
}

/** Recheck at launch admission as well as discovery. A PR can open and
 * squash-merge while the checkout itself stays byte-for-byte identical. */
export function assertFactoryLaunchUnpublished(
  item: Pick<FactoryLocalItem, "worktreePath" | "branch" | "headOid">,
  repository: string,
  prs: readonly PrSummary[],
  replay: boolean,
): void {
  const attached = checkoutPullRequests(item.worktreePath!, repository, prs);
  if (attached.some((pr) => mergedCheckout(pr, item.headOid)
    || (isOpenPr(pr) && (!replay || pr.headRefName !== item.branch || pr.headSha !== item.headOid)))) {
    throw new Error("Factory publication changed. Refresh the branch and pull request.");
  }
}

export function normalizeFactoryLocalProjectKey(
  thread: NavigationThreadSummary, directories = thread.linkedDirectories,
): string | undefined {
  const linked = directories[0];
  if (linked?.id && isHandoffDirectory(linked) && linked.path) {
    return `directory:${linked.path}`;
  }
  if (linked?.worktreePath && linked.path !== linked.worktreePath) {
    const rawProjectKey = thread.projectKey?.startsWith("directory:")
      ? thread.projectKey.slice("directory:".length)
      : thread.projectKey;
    if (!rawProjectKey
      || canonicalCheckoutPathKey(rawProjectKey) === canonicalCheckoutPathKey(linked.worktreePath)) {
      return `directory:${linked.path}`;
    }
  }
  if (thread.projectKey?.startsWith("directory:")) return thread.projectKey;
  if (thread.projectKey) return `directory:${thread.projectKey}`;
  const checkoutKey = thread.checkoutProject?.key;
  if (checkoutKey?.startsWith("directory:")) return checkoutKey;
  if (checkoutKey) return `directory:${checkoutKey}`;
  if (linked?.path) return `directory:${linked.path}`;
  return undefined;
}

export type FactoryOwnershipThreadSummary = NavigationThreadSummary & { factoryTurnCwd?: string };

export function indexFactoryOwnershipThreads(threads: readonly FactoryOwnershipThreadSummary[]) {
  const byProject = new Map<string, Set<FactoryOwnershipThreadSummary>>();
  const byRepository = new Map<string, Set<FactoryOwnershipThreadSummary>>();
  const add = (index: typeof byProject, key: string | undefined, thread: FactoryOwnershipThreadSummary) => {
    if (!key) return;
    const bucket = index.get(key) ?? new Set<FactoryOwnershipThreadSummary>();
    bucket.add(thread);
    index.set(key, bucket);
  };
  const addRepo = (key: string | undefined, thread: FactoryOwnershipThreadSummary) =>
    add(byRepository, normalizeCanonicalRepositoryKey(key), thread);
  for (const thread of threads) {
    const directories = thread.linkedDirectories;
    add(byProject, normalizeFactoryLocalProjectKey(thread, directories), thread);
    addRepo(thread.primaryGitRepository, thread);
    addRepo(thread.gitOriginUrl, thread);
    for (const directory of directories) {
      add(byProject, `directory:${directory.path}`, thread);
      addRepo(directory.repositoryKey, thread);
      for (const key of directory.repositoryKeys ?? []) addRepo(key, thread);
    }
  }
  return (projectKey: string, repositoryKey?: string): FactoryOwnershipThreadSummary[] => [
    ...new Set([...(byProject.get(projectKey) ?? []), ...(repositoryKey ? byRepository.get(repositoryKey) ?? [] : [])]),
  ];
}

interface RepoThreadProjection {
  projectKey: string;
  repositoryKey?: string;
  localHostLabel: string;
  threads: readonly FactoryOwnershipThreadSummary[];
  hasActiveTurn: FactoryLocalItemsPorts["hasActiveTurn"];
  observedBranchByPath?: ReadonlyMap<string, string | undefined>;
}

/**
 * Resolves live local Git branches for unique local checkout paths in a
 * bounded, deduplicated pass (zero subprocesses for standard files-backend
 * repositories via `probeCurrentGitBranch`). Skips remote peer threads and
 * non-existent paths.
 */
export async function resolveFactoryOwnershipCheckoutBranches(
  threads: readonly FactoryOwnershipThreadSummary[],
): Promise<Map<string, string | undefined>> {
  const pathsToRead = new Map<string, string>();
  for (const thread of threads) {
    if (thread.archivedAt !== undefined || thread.settledAt !== undefined) continue;
    if (thread.federation?.ref.target.scope === "remote") continue;
    const rawPaths = [
      thread.factoryTurnCwd,
      ...thread.linkedDirectories.map((dir) => dir.worktreePath ?? dir.path),
    ];
    for (const raw of rawPaths) {
      const trimmed = raw?.trim();
      if (!trimmed) continue;
      const key = canonicalCheckoutPathKey(trimmed);
      if (!pathsToRead.has(key)) pathsToRead.set(key, trimmed);
    }
  }
  const entries = [...pathsToRead.entries()];
  const result = new Map<string, string | undefined>();
  if (entries.length === 0) return result;
  let cursor = 0;
  const workerCount = Math.min(HEAD_READ_CONCURRENCY, entries.length);
  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (cursor < entries.length) {
        const [key, checkoutPath] = entries[cursor++]!;
        const info = await stat(checkoutPath).catch(() => undefined);
        if (!info?.isDirectory()) continue;
        const branch = await readCurrentGitBranch(checkoutPath).catch(() => undefined);
        if (branch !== undefined) {
          result.set(key, branch);
        }
      }
    }),
  );
  return result;
}

export function projectFactoryRepoThreads(input: RepoThreadProjection): FactoryRepoThread[] {
  return [...iterateFactoryRepoThreads(input)];
}

export function projectFactoryPeerOwnership(input: {
  repositoryKeys: readonly string[];
  matched: ReadonlyMap<string, string>;
  localIndex: ReturnType<typeof indexFactoryOwnershipThreads>;
  hasActiveTurn: FactoryLocalItemsPorts["hasActiveTurn"];
  observedBranchByPath?: ReadonlyMap<string, string | undefined>;
}): FactoryPeerLocalItemsResponse {
  const projectsByRepo = new Map<string, string[]>(input.repositoryKeys.map((repo) => [repo, []]));
  for (const [key, repo] of input.matched) projectsByRepo.get(repo)?.push(key);

  let count = 0;
  const deliveryOwnership: Record<string, FactoryRepoThread[]> = {};
  for (const [repositoryKey, keys] of projectsByRepo) {
    const byThread = new Map<string, FactoryRepoThread>();
    const seen = new Set<FactoryOwnershipThreadSummary>();
    if (!keys.length) keys.push(`repo:${repositoryKey}`);
    for (const [index, projectKey] of keys.entries()) {
      // Include the repository bucket once. Later checkouts can still
      // contribute threads known only by their directory.
      for (const thread of iterateFactoryRepoThreads({
        projectKey, repositoryKey, localHostLabel: "This machine", hasActiveTurn: input.hasActiveTurn,
        observedBranchByPath: input.observedBranchByPath,
        threads: input.localIndex(projectKey, index === 0 ? repositoryKey : undefined),
        peerProjects: input.matched, seen,
      })) {
        const existing = byThread.get(thread.threadRef);
        if (existing) {
          if (!existing.adoptionAllowed && thread.adoptionAllowed) byThread.set(thread.threadRef, thread);
          continue;
        }
        if (count >= FACTORY_PEER_LOCAL_ITEMS_LIMIT) {
          return { items: [], truncated: true, deliveryOwnership: Object.fromEntries(input.repositoryKeys.map((key) => [key, []])) };
        }
        byThread.set(thread.threadRef, thread);
        count += 1;
      }
    }
    deliveryOwnership[repositoryKey] = [...byThread.values()];
  }
  return { items: [], deliveryOwnership };
}

function* iterateFactoryRepoThreads(input: RepoThreadProjection & {
  peerProjects?: ReadonlyMap<string, string>;
  seen?: Set<FactoryOwnershipThreadSummary>;
}): Generator<FactoryRepoThread> {
  const matchesRepo = (key: string | undefined) => Boolean(input.repositoryKey
    && normalizeCanonicalRepositoryKey(key) === input.repositoryKey);
  for (const thread of input.threads) {
    if (input.seen?.has(thread)) continue;
    input.seen?.add(thread);
    if (thread.archivedAt !== undefined || thread.settledAt !== undefined) continue;
    const target = thread.federation?.ref.target;
    const instanceId = target?.scope === "remote" ? target.instanceId : undefined;
    // A linked directory is only ownership evidence. Adoption needs the same
    // checkout that the backend's next turn will actually use.
    const effectivePath = thread.factoryTurnCwd && normalizeWorktreePathForComparison(thread.factoryTurnCwd);
    const effectiveDirectory = effectivePath ? thread.linkedDirectories.find((dir) =>
      normalizeWorktreePathForComparison(dir.worktreePath ?? dir.path) === effectivePath
    ) : undefined;
    // A peer returns one row per repository and thread. Prefer its effective
    // checkout over the first matching project, without projecting every clone.
    const effectiveKey = effectiveDirectory && `directory:${effectiveDirectory.path}`;
    const projectKey = effectiveKey && input.repositoryKey && input.peerProjects?.get(effectiveKey) === input.repositoryKey
      ? effectiveKey : input.projectKey;
    const projectPath = projectKey.startsWith("directory:") ? projectKey.slice("directory:".length) : undefined;
    const primary = thread.linkedDirectories[0];
    const belongsToLocalProject = !instanceId && normalizeFactoryLocalProjectKey(thread) === projectKey;
    const directory = (!instanceId ? thread.linkedDirectories.find((dir) => dir.path === projectPath) : undefined)
      ?? (belongsToLocalProject ? primary : undefined)
      ?? thread.linkedDirectories.find((dir) => matchesRepo(dir.repositoryKey) || dir.repositoryKeys?.some(matchesRepo));
    if (!belongsToLocalProject && !directory
      && !matchesRepo(thread.primaryGitRepository) && !matchesRepo(thread.gitOriginUrl)) continue;
    const adoptionAllowed = Boolean(projectPath && !instanceId && effectiveDirectory?.path === projectPath);

    const isPrimary = directory === undefined || directory === primary;
    const titleDirectory = effectivePath ? effectiveDirectory : primary;
    const titleInRepo = titleDirectory
      ? titleDirectory === directory || (directory === undefined && titleDirectory === primary)
        || matchesRepo(titleDirectory.repositoryKey) || titleDirectory.repositoryKeys?.some(matchesRepo)
      : !effectivePath && isPrimary;
    const effectiveMatchesProjected = Boolean(
      effectivePath && (
        (directory === undefined
          && (!effectiveDirectory?.repositoryKey
            || matchesRepo(effectiveDirectory.repositoryKey)
            || effectiveDirectory.repositoryKeys?.some(matchesRepo)))
        || effectiveDirectory === directory
        || (projectPath && effectiveDirectory?.path === projectPath)
        || (directory !== undefined && effectiveDirectory?.path === directory.path)
        || (effectiveDirectory && (matchesRepo(effectiveDirectory.repositoryKey) || effectiveDirectory.repositoryKeys?.some(matchesRepo)))
      ),
    );
    const observedCheckoutPath = !instanceId
      ? (effectiveMatchesProjected
        ? canonicalCheckoutPathKey(effectivePath!)
        : (directory && canonicalCheckoutPathKey(directory.worktreePath ?? directory.path)))
      : undefined;
    const hasObservedBranch = Boolean(
      observedCheckoutPath && input.observedBranchByPath?.has(observedCheckoutPath),
    );
    const observedBranch = hasObservedBranch
      ? input.observedBranchByPath!.get(observedCheckoutPath!)
      : undefined;
    const branches = hasObservedBranch
      ? (observedBranch && observedBranch !== "HEAD" ? [observedBranch] : [])
      : [directory?.gitBranch, ...(isPrimary ? [thread.observedGitBranch, thread.gitBranch] : [])]
          .filter((branch): branch is string => Boolean(branch));
    const prs = (thread.prs ?? []).filter((pr) => isOpenPr(pr) && (
      matchesRepo(`${pr.provider}/${pr.org}/${pr.repo}`)
      || (!input.repositoryKey && isPrimary)
    ));
    const offline = Boolean(instanceId && thread.federation?.peerStatus !== "connected");
    const active = isNavigationThreadRunning(thread)
      || (!instanceId && input.hasActiveTurn({ backend: thread.source, threadId: thread.id }));
    yield {
      threadRef: buildThreadUrl({ backend: thread.source, threadId: thread.id, ...(instanceId ? { instanceId } : {}) }),
      title: thread.title.trim() || branches[0] || "Untitled thread",
      hostLabel: instanceId
        ? (thread.federation?.instanceLabel?.trim() || instanceId)
        : input.localHostLabel,
      status: offline ? "offline" : active ? "active" : "idle",
      adoptionAllowed,
      ...(adoptionAllowed && effectivePath ? { worktreePath: effectivePath } : {}),
      branches: [...new Set(branches)],
      issueReferences: [
        ...extractLinearIssueReferences(thread.summary),
        ...(titleInRepo ? extractLocalGithubIssueReferences(thread.title) : []),
      ],
      pullRequests: prs.map((pr) => ({
        number: pr.number, title: pr.title, headBranch: pr.headRefName, url: pr.url,
        repositoryKey: normalizeCanonicalRepositoryKey(`${pr.provider}/${pr.org}/${pr.repo}`),
      })),
    };
  }
}

async function readLaunchBase(
  ports: FactoryLocalItemsPorts, projectKey: string, cwd: string, baseBranch: string, head: string,
): Promise<Partial<FactoryLocalGitSummary>> {
  const git = ports.git ?? localDeliveryGit;
  if (!isGitObjectId(head)) return {};
  try {
    if (ports.readLaunchBase) {
      const observed = await ports.readLaunchBase(cwd, projectKey, baseBranch, head);
      if (!observed || !isGitObjectId(observed.baseTipCommit)
        || !Number.isSafeInteger(observed.baseAheadCommitCount) || observed.baseAheadCommitCount < 0
        || !Number.isSafeInteger(observed.baseBehindCommitCount) || observed.baseBehindCommitCount < 0) return {};
      const { baseTipCommit, baseAheadCommitCount, baseBehindCommitCount } = observed;
      return { baseTipCommit, baseAheadCommitCount, baseBehindCommitCount, isBehindBase: baseBehindCommitCount > 0 };
    }
    const remote = ports.readDeliveryRemoteName ? await ports.readDeliveryRemoteName(cwd, projectKey)
      : (await readFactoryDeliveryRemote(cwd))?.remoteName ?? "origin";
    if (!remote) return {};
    const prefix = `refs/remotes/${remote}/`;
    const name = baseBranch.startsWith(prefix) ? baseBranch.slice(prefix.length)
      : baseBranch.startsWith(remote + "/") ? baseBranch.slice(remote.length + 1) : baseBranch.replace(/^refs\/heads\//, "");
    const baseTipCommit = (await git(cwd, ["rev-parse", "--verify", prefix + name])).trim();
    if (!isGitObjectId(baseTipCommit)) return {};
    const counts = (await git(cwd, ["rev-list", "--left-right", "--count", `${baseTipCommit}...${head}`])).trim();
    if (!/^\d+\s+\d+$/.test(counts)) return {};
    const [baseBehindCommitCount, baseAheadCommitCount] = counts.split(/\s+/).map(Number);
    return { baseTipCommit, baseBehindCommitCount, baseAheadCommitCount, isBehindBase: baseBehindCommitCount > 0 };
  } catch {
    // A missing ref or failed inspection cannot fall back to a different editor base.
    return {};
  }
}

export function resolveFactoryLaunchPlan(
  projectKey: string, worktreePath: string, branch: string | undefined, baseBranch: string,
  library: FactoryWorkflowLibrarySnapshot, effectiveWorkflow: ReturnType<typeof resolveEffectiveProjectWorkflow>,
) {
  const late = effectiveWorkflow.workflowId === BUILTIN_PR_LATE_WORKFLOW_ID && effectiveWorkflow.prMode === "late";
  const steps = late ? effectiveWorkflow.steps.map((step) => {
    if (!step.snippetId || step.kind !== "prompt") return step;
    const prompt = resolveStepPromptText(step, projectKey, library.snippets);
    return { ...step, text: prompt.source === "snippet_missing" ? "" : prompt.text };
  }) : effectiveWorkflow.steps;
  // Bind the saved attestation, resolved snippet text, automation, workspace
  // and branch names. The scheduler also checks live plan attestation on use.
  // The daily limit and coding budget mode bound later turns, and the ledger reads them live.
  // They say nothing about finished work, so changing them must not discard paid reviews.
  const { excludedThreadRefs: _excluded, spendUsd: _spendUsd, turnMaxUsd: _turnMaxUsd, codingBudgetMode: _codingBudgetMode, ...automation } =
    library.assignments[projectKey]?.automation ?? {};
  const policyKey = late ? createHash("sha256").update(JSON.stringify([
    "pr-late-v2", projectKey, worktreePath, branch, baseBranch,
    library.assignments[projectKey] && { ...library.assignments[projectKey], automation },
    factoryWorkflowPolicyKey({ ...effectiveWorkflow, steps }),
  ])).digest("hex") : undefined;
  return { steps, policyKey };
}

export async function collectFactoryLocalItems(
  ports: FactoryLocalItemsPorts,
  trackedProjectKeys: readonly string[],
): Promise<FactoryLocalItem[]> {
  const trackedSet = new Set(trackedProjectKeys);
  if (trackedSet.size === 0) return [];

  const now = ports.now?.() ?? Date.now();
  const library = ports.readWorkflowLibrary();
  const threads = await ports.listThreads();
  const eligibleThreads: Array<{
    thread: NavigationThreadSummary;
    projectKey: string;
    primaryDir: NonNullable<NavigationThreadSummary["linkedDirectories"][number]>;
    isRemote: boolean;
    remoteInstanceId?: string;
    attached: PrSummary[];
    repository?: string;
  }> = [];

  for (const thread of threads) {
    const federationTarget = thread.federation?.ref.target;
    const isRemote = federationTarget?.scope === "remote";
    const primaryDir = resolveFactoryPrimaryDirectory(thread, isRemote);
    const projectKey = (!isRemote && primaryDir && primaryDir !== thread.linkedDirectories[0] && primaryDir.path)
      ? `directory:${primaryDir.path}`
      : normalizeFactoryLocalProjectKey(
          thread,
          primaryDir ? [primaryDir] : thread.linkedDirectories,
        );
    if (!projectKey || !trackedSet.has(projectKey) || !primaryDir) continue;
    const repository = primaryDir.repositoryKey ?? ports.repositoryKey?.(projectKey) ?? thread.primaryGitRepository ?? thread.gitOriginUrl;
    const attached = checkoutPullRequests(primaryDir.worktreePath ?? primaryDir.path, repository, thread.prs ?? []);
    // A local branch in navigation can lag a switch or detach. Only the
    // owner can resolve it against the live checkout below.
    const hasOpenPr = isRemote && attached.some(isOpenPr);
    const remoteInstanceId = federationTarget?.scope === "remote" ? federationTarget.instanceId : undefined;
    const peerOnline = !isRemote || !thread.federation?.peerStatus || thread.federation.peerStatus === "connected";
    const agentRunning = peerOnline && (
      (!isRemote && ports.hasActiveTurn({ backend: thread.source, threadId: thread.id }))
      || thread.threadStatus === "active"
      || thread.hasActiveSubAgent === true
      || thread.hasBackgroundTasks === true
    );
    const identity = { backend: thread.source, threadId: thread.id };
    const mergedPr = !isRemote && !agentRunning
      ? selectLatestMergedContinuationPr(attached)
      : undefined;
    const continuationRecord = !isRemote
      ? ports.readContinuationRecord?.(thread.source, thread.id)
      : undefined;
    const continuationPlan = mergedPr
      ? summarizeThreadContinuationPlan(ports.listOpenThreadTodos?.(identity))
      : undefined;
    const prelimContinuation = mergedPr
      ? evaluateFactoryPostMergeContinuation({
        mergedPr,
        hasOpenPr,
        agentRunning,
        reviewRunning: ports.isLiveReviewRunning(identity),
        git: thread.gitWorkingState,
        plan: continuationPlan,
        record: continuationRecord,
        autopilotMode: ports.readProjectAutopilotMode(projectKey),
        autoContinueAfterMerge: ports.readProjectAutoContinueAfterMerge?.(projectKey),
        now,
        referenceMergedAt: thread.updatedAt,
      })
      : undefined;

    const prelimBranch = thread.observedGitBranch?.trim()
      || primaryDir?.gitBranch?.trim()
      || thread.gitBranch?.trim()
      || undefined;
    // Only filter remote threads from cached `gitWorkingState` here. Local
    // checkouts read live HEAD/branch/status below, so a stale cached
    // `headCommit` must not hide newly committed or dirtied local work.
    const prelimLanded = isRemote && Boolean(thread.gitWorkingState && resolveLandedPullRequest({
      prs: attached,
      gitWorkingState: thread.gitWorkingState,
      branch: prelimBranch,
      repositoryKey: primaryDir?.repositoryKey ?? thread.primaryGitRepository,
    }));
    const effectiveGitWorkingState = prelimLanded && thread.gitWorkingState
      ? {
          ...thread.gitWorkingState,
          baseAheadCommitCount: 0,
          baseBehindCommitCount: 0,
          isBehindBase: false,
          unpushedCommits: 0,
        }
      : thread.gitWorkingState;
    const isPrLateAssignment = !isRemote && library.assignments[projectKey]?.workflowId === BUILTIN_PR_LATE_WORKFLOW_ID;
    const deliveryBaseBranch = ports.readDeliveryBaseBranch?.(projectKey);
    const checkDeliveryBase = isPrLateAssignment
      && deliveryBaseBranch !== thread.gitWorkingState?.baseBranch;
    // A clean navigation cache can predate new commits, a stored failure/handback,
    // or absent/stale ACP summary fields. Only a fresh checkout read can settle it.
    const idleCleanPrLate = isPrLateAssignment
      && !agentRunning && !checkDeliveryBase && !prelimContinuation && !thread.lock
      && thread.archivedAt === undefined && thread.settledAt === undefined
      && !thread.gitWorkingState?.baseAheadCommitCount && !thread.gitWorkingState?.unpushedCommits
      && !thread.gitWorkingState?.dirtyFiles && !thread.gitWorkingState?.untrackedFiles;
    const pendingRun = idleCleanPrLate
      ? ports.readWorkflowRun(thread.source, thread.id) : undefined;
    const hasPendingPrLateRun = Boolean(
      pendingRun?.failed
      || pendingRun?.running
      || pendingRun?.handback?.state === "active"
      || pendingRun?.handback?.state === "publishing",
    );
    const hasPrePrLinkedWorktreeOrMissingBranch = idleCleanPrLate
      && !thread.prs?.length
      && (
        !prelimBranch
        || prelimBranch === "HEAD"
        || Boolean(
          primaryDir.worktreePath
          && normalizeWorktreePathForComparison(primaryDir.worktreePath)
            !== normalizeWorktreePathForComparison(primaryDir.path),
        )
      );
    const hasUxState = isPrLateAssignment && Boolean(ports.hasUxState?.({
      backend: thread.source,
      threadId: thread.id,
      branch: prelimBranch,
      worktreePath: primaryDir.worktreePath ?? primaryDir.path,
    }));
    const eligible = isFactoryLocalThread(
      {
        projectKey,
        archivedAt: thread.archivedAt,
        settledAt: thread.settledAt,
        locked: thread.lock !== undefined,
        agentRunning,
        hasGitDirectory: Boolean(primaryDir),
        hasOpenPr,
        hasPendingContinuation: Boolean(
          hasPendingPrLateRun || hasPrePrLinkedWorktreeOrMissingBranch
          || prelimContinuation || checkDeliveryBase || hasUxState || (!isRemote && ports.isLocalOnly?.(projectKey)),
        ),
        gitWorkingState: effectiveGitWorkingState,
      },
      trackedSet,
    );
    if (!eligible) continue;
    eligibleThreads.push({ thread, projectKey, primaryDir, isRemote, remoteInstanceId, attached, repository });
  }

  // Resolve real git checkout state (HEAD OID, branch, cleanliness) for local
  // checkouts in parallel (bounded concurrency), deduplicated by normalized
  // checkout path so pre-PR rows never rely on absent or stale summary fields
  // and shared paths are inspected once.
  const headOidByPath = new Map<string, string | undefined>();
  const checkoutByPath = new Map<string, FactoryContinuationWorktreeHead | null>();
  const checkoutIdentityValidByPair = new Map<string, boolean>();
  const localIdentityPairs = new Map<string, { projectPath: string; checkoutPath: string }>();
  const validateRealCheckoutIdentity = !ports.git && !ports.readHeadOid;
  for (const { projectKey, primaryDir, isRemote } of eligibleThreads) {
    if (isRemote) continue;
    const checkoutPath = primaryDir.worktreePath ?? primaryDir.path;
    if (!checkoutPath) continue;
    const pathKey = canonicalCheckoutPathKey(checkoutPath);
    if (validateRealCheckoutIdentity && projectKey.startsWith("directory:")) {
      const projectPath = projectKey.slice("directory:".length);
      const pairKey = `${canonicalCheckoutPathKey(projectPath)}\0${pathKey}`;
      if (!localIdentityPairs.has(pairKey)) {
        localIdentityPairs.set(pairKey, { projectPath, checkoutPath });
      }
    }
  }
  const commonDirCache = new Map<string, Promise<string | undefined>>();
  if (localIdentityPairs.size > 0) {
    const pairEntries = [...localIdentityPairs.entries()];
    let pairCursor = 0;
    const pairWorkers = Math.min(HEAD_READ_CONCURRENCY, pairEntries.length);
    await Promise.all(
      Array.from({ length: pairWorkers }, async () => {
        while (pairCursor < pairEntries.length) {
          const [pairKey, { projectPath, checkoutPath }] = pairEntries[pairCursor++]!;
          checkoutIdentityValidByPair.set(
            pairKey,
            await verifyLocalCheckoutBelongsToProject(projectPath, checkoutPath, commonDirCache),
          );
        }
      }),
    );
  }
  const localCheckoutsToRead = new Map<string, string>();
  for (const { projectKey, primaryDir, isRemote } of eligibleThreads) {
    if (isRemote) continue;
    const checkoutPath = primaryDir.worktreePath ?? primaryDir.path;
    if (!checkoutPath) continue;
    const pathKey = canonicalCheckoutPathKey(checkoutPath);
    const pairKey = projectKey.startsWith("directory:")
      ? `${canonicalCheckoutPathKey(projectKey.slice("directory:".length))}\0${pathKey}`
      : undefined;
    if (pairKey && checkoutIdentityValidByPair.get(pairKey) === false) continue;
    if (!localCheckoutsToRead.has(pathKey)) localCheckoutsToRead.set(pathKey, checkoutPath);
  }
  const localEntries = [...localCheckoutsToRead.entries()];
  if (localEntries.length > 0) {
    let cursor = 0;
    const workerCount = Math.min(HEAD_READ_CONCURRENCY, localEntries.length);
    await Promise.all(
      Array.from({ length: workerCount }, async () => {
        while (cursor < localEntries.length) {
          const [pathKey, checkoutPath] = localEntries[cursor++]!;
          if (ports.readCheckoutHead) {
            const preProbed = await ports.readCheckoutHead(checkoutPath);
            if (preProbed) {
              checkoutByPath.set(pathKey, preProbed);
              headOidByPath.set(pathKey, preProbed.headOid);
              continue;
            }
          }
          if (ports.readHeadOid) {
            const oid = await readCheckoutHeadOid(checkoutPath, ports);
            headOidByPath.set(pathKey, oid);
            continue;
          }
          const git = ports.git ?? defaultThreadGitRunner;
          const checkout = await readFactoryContinuationWorktreeHead(
            checkoutPath,
            (args) => git(checkoutPath, args, { timeoutMs: HEAD_READ_TIMEOUT_MS }),
          );
          checkoutByPath.set(pathKey, checkout ?? null);
          headOidByPath.set(pathKey, checkout?.headOid);
        }
      }),
    );
  }

  const candidates: Array<{
    prelimItem: FactoryLocalItem;
    thread: NavigationThreadSummary;
    repository?: string;
    late: boolean;
    isRemote: boolean;
    agentRunning: boolean;
    run: FactoryWorkflowRun | undefined;
    continuation: FactoryLocalItem["continuation"];
    gitSummary: FactoryLocalGitSummary;
    plan: FactoryLocalItem["plan"];
    autopilotMode: FactoryAutopilotMode;
    headOid: string | undefined;
    review: FactoryLocalReviewState;
    identity: { backend: AppServerBackendKind; threadId: string };
  }> = [];
  const localGitSummaries = new Map<string, Partial<FactoryLocalGitSummary>>();

  for (const { thread, projectKey, primaryDir, isRemote, remoteInstanceId, attached, repository } of eligibleThreads) {
    const identity = { backend: thread.source, threadId: thread.id };
    const peerOnline = !isRemote || !thread.federation?.peerStatus || thread.federation.peerStatus === "connected";
    const agentRunning = peerOnline && (
      (!isRemote && ports.hasActiveTurn(identity))
      || thread.threadStatus === "active"
      || thread.hasActiveSubAgent === true
      || thread.hasBackgroundTasks === true
    );
    const review = summarizeThreadReview(
      ports.iterateThreadReviews(identity),
      !isRemote && ports.isLiveReviewRunning(identity),
    );
    let run = ports.readWorkflowRun(thread.source, thread.id);
    const effectiveWorkflow = resolveEffectiveProjectWorkflow(
      projectKey,
      library,
      ports.readRepoWorkflow?.(projectKey),
      !isRemote && ports.isLocalOnly?.(projectKey),
    );
    const autopilotMode = ports.readProjectAutopilotMode(projectKey);
    const gitState = thread.gitWorkingState;
    const checkoutPath = primaryDir.worktreePath ?? primaryDir.path;
    const pathKey = canonicalCheckoutPathKey(checkoutPath);
    const pairKey = projectKey.startsWith("directory:")
      ? `${canonicalCheckoutPathKey(projectKey.slice("directory:".length))}\0${pathKey}`
      : undefined;
    const checkoutIdentityValid = isRemote
      || !pairKey
      || !checkoutIdentityValidByPair.has(pairKey)
      || checkoutIdentityValidByPair.get(pairKey) === true;
    const hasObservedCheckout = !isRemote && checkoutByPath.has(pathKey);
    const observedCheckout = hasObservedCheckout ? checkoutByPath.get(pathKey) : undefined;
    const checkout = checkoutIdentityValid && observedCheckout ? observedCheckout : undefined;
    const branch = !checkoutIdentityValid
      ? undefined
      : hasObservedCheckout
        ? (checkout?.branch?.trim() || undefined)
        : (thread.observedGitBranch?.trim()
          || primaryDir.gitBranch?.trim()
          || thread.gitBranch?.trim()
          || undefined);
    const detached = !branch || branch === "HEAD";
    const localBase = effectiveWorkflow.prMode === "local" ? ports.localBaseRef?.(projectKey) : undefined;
    const baseBranch = localBase?.slice("refs/heads/".length) || ports.readDeliveryBaseBranch?.(projectKey) || gitState?.baseBranch?.trim() || "main";
    const headOid = !checkoutIdentityValid
      ? undefined
      : !isRemote
        ? (hasObservedCheckout ? checkout?.headOid : (headOidByPath.get(pathKey) ?? gitState?.headCommit))
        : (gitState?.headCommit
          ?? (gitState?.baseTipCommit && gitState.baseAheadCommitCount === 0
            ? gitState.baseTipCommit
            : review.headOid));

    if (!isRemote && attached.some((pr) => openOnCheckout(pr, branch, headOid))
      && !ports.reconcilePublication?.(thread)) continue;
    const late = effectiveWorkflow.workflowId === BUILTIN_PR_LATE_WORKFLOW_ID && effectiveWorkflow.prMode === "late";
    const { steps, policyKey } = resolveFactoryLaunchPlan(
      projectKey, primaryDir.worktreePath ?? primaryDir.path, branch, baseBranch, library, effectiveWorkflow,
    );

    const gitSummary: FactoryLocalGitSummary = {
      dirtyFiles: checkout?.dirty === false ? 0 : Math.max(gitState?.dirtyFiles ?? 0, checkout?.dirty ? 1 : 0),
      dirtyAdditions: gitState?.dirtyAdditions ?? 0,
      dirtyDeletions: gitState?.dirtyDeletions ?? 0,
      untrackedFiles: checkout?.dirty === false ? 0 : gitState?.untrackedFiles ?? 0,
      unpushedCommits: gitState?.unpushedCommits ?? 0,
      ...(effectiveWorkflow.prMode === "local" ? { localDeliveryBranchReady: false } : {}),
      ...(effectiveWorkflow.prMode !== "local" && gitState?.baseTipCommit ? { baseTipCommit: gitState.baseTipCommit } : {}),
      ...(gitState?.baseAheadCommitCount !== undefined ? { baseAheadCommitCount: gitState.baseAheadCommitCount } : {}),
      ...(gitState?.baseBehindCommitCount !== undefined ? { baseBehindCommitCount: gitState.baseBehindCommitCount } : {}),
      ...(gitState?.isBehindBase !== undefined ? { isBehindBase: gitState.isBehindBase } : {}),
    };
    if (late && !isRemote) {
      delete gitSummary.baseTipCommit;
      delete gitSummary.baseAheadCommitCount;
      delete gitSummary.baseBehindCommitCount;
      delete gitSummary.isBehindBase;
      if (headOid) {
        const cwd = primaryDir.worktreePath ?? primaryDir.path;
        const key = JSON.stringify([projectKey, canonicalCheckoutPathKey(cwd), baseBranch, headOid]);
        const summary = localGitSummaries.get(key) ?? await readLaunchBase(ports, projectKey, cwd, baseBranch, headOid);
        localGitSummaries.set(key, summary);
        Object.assign(gitSummary, summary);
      }
    }
    if (localBase && headOid) {
      const cwd = primaryDir.worktreePath ?? primaryDir.path;
      const checkoutKey = `${canonicalCheckoutPathKey(cwd)}\0${localBase}\0${headOid}`;
      const localSummary = localGitSummaries.get(checkoutKey) ?? await readLocalDeliveryGitSummary(ports.git ?? localDeliveryGit, cwd, localBase, headOid);
      localGitSummaries.set(checkoutKey, localSummary);
      Object.assign(gitSummary, localSummary);
    }
    const landedMergedPr = resolveLandedPullRequest({
      prs: attached,
      gitWorkingState: {
        headCommit: headOid,
        baseAheadCommitCount: gitSummary.baseAheadCommitCount,
        unpushedCommits: gitSummary.unpushedCommits,
        baseRepository: gitState?.baseRepository,
      },
      branch,
      repositoryKey: primaryDir.repositoryKey ?? thread.primaryGitRepository,
    });
    if (landedMergedPr) {
      gitSummary.baseAheadCommitCount = 0;
      gitSummary.baseBehindCommitCount = 0;
      gitSummary.isBehindBase = false;
      gitSummary.unpushedCommits = 0;
    }
    if (effectiveWorkflow.prMode === "local" && !agentRunning && !gitSummary.rebaseInProgress
      && gitSummary.dirtyFiles + gitSummary.untrackedFiles + (gitSummary.baseAheadCommitCount ?? 0) === 0) continue;
    const landed = effectiveWorkflow.steps.find((step) => step.kind === "land_local");
    if (landed && headOid && gitSummary.dirtyFiles + gitSummary.untrackedFiles === 0
      && run?.done.some((entry) => entry.stepId === landed.id && entry.headOid === headOid)) continue;

    // Pure in-memory reconciliation on read (0 SQLite writes; event-driven settlement persists).
    if (run?.running && !agentRunning && review.status !== "running") {
      run = reconcileSettledWorkflowRun({
        run,
        steps: effectiveWorkflow.steps,
        headOid,
        agentRunning,
        review,
        git: gitSummary,
        now,
      }).run;
    }

    const continuationRecord = !isRemote
      ? ports.readContinuationRecord?.(thread.source, thread.id)
      : undefined;
    const mergedPr = !isRemote && !agentRunning
      ? selectLatestMergedContinuationPr(attached.filter((pr) => sameBranch(pr, branch)))
      : undefined;
    const continuationPlan = mergedPr
      ? summarizeThreadContinuationPlan(ports.listOpenThreadTodos?.(identity))
      : undefined;
    const continuation = mergedPr
      ? evaluateFactoryPostMergeContinuation({
        mergedPr,
        hasOpenPr: false,
        agentRunning,
        reviewRunning: review.status === "running",
        headOid,
        git: gitSummary,
        plan: continuationPlan,
        record: continuationRecord,
        autopilotMode,
        autoContinueAfterMerge: ports.readProjectAutoContinueAfterMerge?.(projectKey),
        now,
        referenceMergedAt: thread.updatedAt,
      })
      : undefined;

    if (landedMergedPr && !agentRunning && !run?.running && !continuation
      && gitSummary.dirtyFiles + gitSummary.untrackedFiles === 0) continue;
    const { plan, badges } = deriveLocalPrePrPlan(
      {
        workflowId: effectiveWorkflow.workflowId,
        policyKey,
        branchReady: !detached && branch !== baseBranch && branch !== baseBranch.replace(/^origin\//, ""),
        headOid,
        agentRunning,
        git: gitSummary,
        review,
      },
      steps,
      run,
    );
    const nextLanding = localBase && plan.find((entry) => entry.step.kind === "land_local" && entry.status === "current");
    const localLandingWarning = localBase && nextLanding ? await ports.readLandingWarning?.(projectKey, localBase) : undefined;
    if (localLandingWarning && nextLanding) {
      nextLanding.status = "blocked";
      nextLanding.blockedReason = localLandingWarning;
      nextLanding.subLabel = "Checkout dirty";
    }
    const threadRef = buildThreadUrl({
      backend: thread.source,
      threadId: thread.id,
      ...(remoteInstanceId ? { instanceId: remoteInstanceId } : {}),
    });
    const harnessLabel = formatFactoryHarnessLabel(thread.source, thread.model);
    const key: `thread:${string}` = remoteInstanceId
      ? `thread:${remoteInstanceId}:${thread.source}:${thread.id}`
      : `thread:${thread.source}:${thread.id}`;
    const repoKey = ports.repositoryKey?.(projectKey);
    const prelimItem: FactoryLocalItem = {
      key,
      projectKey,
      projectLabel: ports.projectLabel(projectKey),
      ...(repoKey ? { repositoryKey: repoKey } : {}),
      ...(!remoteInstanceId ? { ownerProjectKey: projectKey } : {}),
      backend: thread.source,
      threadId: thread.id,
      threadRef,
      title: thread.title?.trim() || branch || "Untitled thread",
      ...(thread.model ? { model: thread.model } : {}),
      ...(harnessLabel ? { harnessLabel } : {}),
      ...(remoteInstanceId
        ? {
          peer: {
            instanceId: remoteInstanceId,
            instanceLabel: thread.federation?.instanceLabel || remoteInstanceId,
            status: thread.federation?.peerStatus,
          },
        }
        : {}),
      worktreePath: primaryDir.worktreePath ?? primaryDir.path,
      ...(branch && !detached ? { branch } : {}),
      detached,
      baseBranch,
      ...(headOid ? { headOid } : {}),
      agentRunning,
      lastActivityAt: Math.max(thread.updatedAt ?? 0, run?.updatedAt ?? 0),
      idleSinceAt: thread.updatedAt,
      ...(thread.snoozedUntil && thread.snoozedUntil > now ? { snoozedUntil: thread.snoozedUntil } : {}),
      git: gitSummary,
      review,
      workflowId: effectiveWorkflow.workflowId,
      workflowName: effectiveWorkflow.workflowName,
      ...(late && effectiveWorkflow.source === "customized" ? { canSkipPrompt: true } : {}),
      ...(policyKey ? { policyKey } : {}),
      prMode: effectiveWorkflow.prMode,
      ...(localLandingWarning ? { localLandingWarning } : {}),
      plan,
      disposition: disposeLocalThread({
        plan,
        autopilotMode,
        headOid,
        agentRunning,
        idleSinceAt: thread.updatedAt,
        now,
        run,
        continuation,
        workflowId: effectiveWorkflow.workflowId,
        branch: !detached ? branch : undefined,
        detached,
        worktreePath: primaryDir.worktreePath ?? primaryDir.path,
        baseBranch,
        policyKey,
        ...(late && !isRemote && review.status !== "running" ? { stoppedTurn: ports.stoppedTurn?.(identity) } : {}),
      }),
      badges,
      ...(run ? { run } : {}),
      ...(continuation ? { continuation } : {}),
      ...(continuationRecord?.loopEnabled ? { continuationLoopEnabled: true } : {}),
    };
    candidates.push({
      prelimItem,
      thread,
      repository,
      late,
      isRemote,
      agentRunning,
      run,
      continuation,
      gitSummary,
      plan,
      autopilotMode,
      headOid,
      review,
      identity,
    });
  }

  const uxActions = new Array<FactoryLaunchUxActionState | undefined>(candidates.length);
  if (ports.inspectUx) {
    const inspectIndices: number[] = [];
    for (let i = 0; i < candidates.length; i += 1) {
      const candidate = candidates[i]!;
      if (candidate.late && !candidate.isRemote) inspectIndices.push(i);
    }
    if (inspectIndices.length > 0) {
      let inspectCursor = 0;
      const inspectWorkers = Math.min(HEAD_READ_CONCURRENCY, inspectIndices.length);
      await Promise.all(
        Array.from({ length: inspectWorkers }, async () => {
          while (inspectCursor < inspectIndices.length) {
            const idx = inspectIndices[inspectCursor++]!;
            uxActions[idx] = await ports.inspectUx!(candidates[idx]!.prelimItem);
          }
        }),
      );
    }
  }

  const items: Array<{ item: FactoryLocalItem; thread: NavigationThreadSummary; repository?: string }> = [];
  for (let i = 0; i < candidates.length; i += 1) {
    const candidate = candidates[i]!;
    const uxAction = uxActions[i];
    if (candidate.late && !candidate.isRemote && !candidate.agentRunning && !candidate.run?.running
      && !candidate.continuation && !uxAction
      && candidate.gitSummary.dirtyFiles + candidate.gitSummary.untrackedFiles === 0
      && candidate.gitSummary.baseAheadCommitCount === 0) continue;
    const item: FactoryLocalItem = uxAction
      ? {
          ...candidate.prelimItem,
          uxAction,
          disposition: disposeLocalThread({
            plan: candidate.plan,
            autopilotMode: candidate.autopilotMode,
            headOid: candidate.headOid,
            agentRunning: candidate.agentRunning,
            idleSinceAt: candidate.thread.updatedAt,
            now,
            run: candidate.run,
            continuation: candidate.continuation,
            uxAction,
            workflowId: candidate.prelimItem.workflowId,
            branch: candidate.prelimItem.branch,
            detached: candidate.prelimItem.detached,
            worktreePath: candidate.prelimItem.worktreePath,
            baseBranch: candidate.prelimItem.baseBranch,
            policyKey: candidate.prelimItem.policyKey,
            ...(candidate.late && !candidate.isRemote && candidate.review.status !== "running"
              ? { stoppedTurn: ports.stoppedTurn?.(candidate.identity) }
              : {}),
          }),
        }
      : candidate.prelimItem;
    items.push({ item, thread: candidate.thread, repository: candidate.repository });
  }

  // Check the entire batch after the last await. A merge or attachment can
  // arrive while another worktree is being inspected. Never treat a peer's
  // review head as a current checkout observation.
  return items.flatMap(({ item, thread, repository }) => {
    if (item.peer) return [item];
    const prs = checkoutPullRequests(item.worktreePath!, repository, ports.currentPullRequests?.(thread) ?? thread.prs ?? []);
    const open = prs.some((pr) => openOnCheckout(pr, item.branch, item.headOid));
    if (open && !ports.reconcilePublication?.(thread)) return [];
    if (item.continuation) return [item];
    const landed = prs.some((pr) => mergedCheckout(pr, item.headOid) && sameBranch(pr, item.branch));
    if (landed && item.git.dirtyFiles + item.git.untrackedFiles === 0) return [];
    return [item];
  });
}

export interface FactoryOpenLocalPrRequest {
  projectKey: string;
  backend: AppServerBackendKind;
  threadId: string;
  draft?: boolean;
  title?: string;
  body?: string;
  branchName?: string;
  ignoreBehindBase?: boolean;
}

export interface FactoryOpenLocalPrResult {
  ok: true;
  prNumber: number;
  prUrl: string;
  branch: string;
  headOid: string;
}

export interface FactoryOpenLocalPrPorts {
  beforePublish?: () => void;
  authorize?: (headOid: string) => Promise<void>;
  git?: ThreadGitRunner;
  resolveWorktree: (backend: AppServerBackendKind, threadId: string) => Promise<{
    cwd: string;
    origin: GitHubRepoRef;
    remoteName?: string;
    title: string;
    baseBranch: string;
    badges: FactoryLocalItem["badges"];
    rebaseRequired: boolean;
  }>;
  requestGithub: ForgeCiClient["requestGithub"];
  attachPullRequest: (params: {
    backend: AppServerBackendKind;
    threadId: string;
    prUrl: string;
    prNumber: number;
    origin: GitHubRepoRef;
    title: string;
    draft: boolean;
    headBranch: string;
    baseBranch: string;
    headSha: string;
  }) => Promise<void>;
  clearWorkflowRun?: (backend: AppServerBackendKind, threadId: string) => void;
}

function slugifyBranchName(title: string): string {
  const slug = title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48);
  return `feat/${slug || "local-work"}`;
}

export async function openFactoryLocalPullRequest(
  ports: FactoryOpenLocalPrPorts,
  request: FactoryOpenLocalPrRequest,
): Promise<FactoryOpenLocalPrResult> {
  const git = ports.git ?? defaultThreadGitRunner;
  const resolved = await ports.resolveWorktree(request.backend, request.threadId);
  const { cwd, origin, baseBranch } = resolved;
  const remote = resolved.remoteName ?? "origin";

  const statusOut = (await git(cwd, ["status", "--porcelain"])).trim();
  if (statusOut.length > 0) {
    throw new Error("Commit uncommitted changes before opening a pull request.");
  }

  let branch = (await git(cwd, ["symbolic-ref", "--quiet", "--short", "HEAD"]).catch(() => "")).trim();
  if (!branch) {
    const targetBranch = request.branchName?.trim() || slugifyBranchName(request.title || resolved.title);
    if (!isAcceptableBranchName(targetBranch)) {
      throw new Error(`"${targetBranch}" is not a valid branch name.`);
    }
    await git(cwd, ["switch", "-c", targetBranch], { timeoutMs: 30_000 });
    branch = targetBranch;
  }
  if (branch === baseBranch) throw new Error("Open a pull request from a branch other than the base branch.");

  const baseRef = `refs/remotes/${remote}/${baseBranch}`;
  const onBaseReadError = () => {
    if (ports.authorize) throw new Error("Factory could not refresh the delivery base before opening the pull request.");
    return "0";
  };
  // Refresh the exact remote-tracking ref used by the policy check, including on custom refmaps.
  const fetchArgs = ports.authorize
    ? ["fetch", "--no-tags", "--no-write-fetch-head", "--refmap=", "--", remote, `+refs/heads/${baseBranch}:${baseRef}`]
    : ["fetch", "--", remote, baseBranch];
  await git(cwd, fetchArgs, { timeoutMs: 60_000 }).catch(onBaseReadError);
  const behindRaw = (await git(cwd, ["rev-list", "--count", `HEAD..${baseRef}`]).catch(onBaseReadError)).trim();
  if (ports.authorize && !/^\d+$/.test(behindRaw)) onBaseReadError();
  const behindCount = Number.parseInt(behindRaw, 10) || 0;
  if (behindCount > 0 && resolved.rebaseRequired && !request.ignoreBehindBase) {
    throw new Error(`Branch is ${behindCount} commit${behindCount === 1 ? "" : "s"} behind ${remote}/${baseBranch}. Rebase first or use Open PR now.`);
  }

  const headOid = (await git(cwd, ["rev-parse", "HEAD"])).trim();
  await ports.authorize?.(headOid);
  ports.beforePublish?.();
  if (ports.authorize) {
    await git(cwd, ["push", "--", remote, `${headOid}:refs/heads/${branch}`], { timeoutMs: 120_000 });
  } else {
    await git(cwd, ["push", "--set-upstream", "--", remote, `HEAD:refs/heads/${branch}`], { timeoutMs: 120_000 });
  }

  const checklist = formatWorkflowBadgeChecklist(resolved.badges, headOid);
  const baseBody = request.body?.trim() || `Opened from PwrAgent Factory (${branch}).`;
  const finalBody = checklist ? `${baseBody}\n\n### Pre-PR Workflow\n${checklist}` : baseBody;
  const prTitle = (request.title?.trim() || resolved.title || branch).slice(0, 250);
  const draft = request.draft === true;

  await ports.authorize?.(headOid);
  ports.beforePublish?.();
  const created = await ports.requestGithub(
    { host: origin.host, owner: origin.owner, repo: origin.repo, provider: "github" },
    {
      method: "POST",
      path: `repos/${encodeURIComponent(origin.owner)}/${encodeURIComponent(origin.repo)}/pulls`,
      beforeDispatch: () => {
        try {
          ports.beforePublish?.();
        } catch (error) {
          throw new ForgeReadError("cancelled", error instanceof Error ? error.message : "Factory enrollment changed.");
        }
      },
      body: {
        title: prTitle,
        head: branch,
        base: baseBranch,
        body: finalBody,
        draft,
      },
    },
  ) as { number?: number; html_url?: string } | undefined;

  const prNumber = typeof created?.number === "number" ? created.number : undefined;
  const prUrl = typeof created?.html_url === "string"
    ? created.html_url
    : prNumber
      ? `https://${origin.host}/${origin.owner}/${origin.repo}/pull/${prNumber}`
      : undefined;
  if (!prNumber || !prUrl) {
    throw new Error("GitHub did not return a pull request number.");
  }

  await ports.attachPullRequest({
    backend: request.backend,
    threadId: request.threadId,
    prUrl,
    prNumber,
    origin,
    title: prTitle,
    draft,
    headBranch: branch,
    baseBranch,
    headSha: headOid,
  });
  ports.clearWorkflowRun?.(request.backend, request.threadId);

  return { ok: true, prNumber, prUrl, branch, headOid };
}

export type FactoryAdvanceLocalStepOverride =
  | "open_pr_now"
  | "skip"
  | "continue_gate"
  | "continue_without_fixing"
  | "abort_rebase"
  | "hold"
  | "release_hold"
  | "commit_only";

export interface FactoryAdvanceLocalStepRequest {
  projectKey: string;
  backend: AppServerBackendKind;
  threadId: string;
  stepId: string;
  override?: FactoryAdvanceLocalStepOverride;
  commitMessage?: string;
  branchName?: string;
  draft?: boolean;
  landing?: { method: FactoryLocalLandingMethod; headOid: string; baseOid: string };
}

export interface FactoryAdvanceLocalStepResult {
  ok: true;
  action: string;
  prNumber?: number;
  prUrl?: string;
  commit?: string;
  warnings?: string[];
}

export interface FactoryAdvanceLocalStepPorts {
  git?: ThreadGitRunner;
  readLocalItem: (projectKey: string, backend: AppServerBackendKind, threadId: string) => Promise<FactoryLocalItem | undefined>;
  readWorkflowLibrary: () => FactoryWorkflowLibrarySnapshot;
  readWorkflowRun: (backend: AppServerBackendKind, threadId: string) => FactoryWorkflowRun | undefined;
  saveWorkflowRun: (run: FactoryWorkflowRun) => void;
  listProjectSkills: (projectKey: string) => Promise<FactoryProjectSkillsResponse>;
  submitThreadReply: (params: { backend: AppServerBackendKind; threadId: string; prompt: string }) => Promise<{ turnId?: string }>;
  startManagedReview: (params: { backend: AppServerBackendKind; threadId: string; baseBranch: string }) => Promise<void>;
  declineOpenReviewFindings: (params: { backend: AppServerBackendKind; threadId: string; reviewId?: string; reason: string }) => Promise<void>;
  openLocalPullRequest: (request: FactoryOpenLocalPrRequest) => Promise<FactoryOpenLocalPrResult>;
  verifyLocal?: (item: FactoryLocalItem) => Promise<{ headOid: string; baseOid: string }>;
  rebaseLocal?: (item: FactoryLocalItem) => Promise<void>;
  landLocal?: (item: FactoryLocalItem, landing: NonNullable<FactoryAdvanceLocalStepRequest["landing"]>) => Promise<string>;
  now?: () => number;
}

export class FactoryWorkflowAuthorityChanged extends Error {}

export function recordFactoryAutomaticWorkflowFailure(
  ports: Pick<FactoryAdvanceLocalStepPorts, "readWorkflowRun" | "saveWorkflowRun">,
  item: FactoryLocalItem, step: FactoryWorkflowStep, now: number,
): void {
  const existing = ports.readWorkflowRun(item.backend, item.threadId);
  if (existing?.failed?.stepId === step.id && existing.failed.headOid === item.headOid) return;
  const reason = step.kind === "open_pr"
    ? "Factory could not finish opening the pull request. Check the remote before retrying from the Factory drawer."
    : `Factory could not finish ${step.label}. Retry the step from the Factory drawer.`;
  ports.saveWorkflowRun({
    workflowId: item.workflowId, backend: item.backend, threadId: item.threadId, done: [], resumedGates: [],
    ...existing, running: undefined,
    failed: { stepId: step.id, headOid: item.headOid, reason, at: now },
    log: [...(existing?.log ?? []), { stepId: step.id, stepLabel: step.label, event: "failed" as const, detail: reason, at: now }].slice(-24),
    updatedAt: now,
  });
}

async function assertLocalDeliveryCommitBranch(git: ThreadGitRunner, item: FactoryLocalItem) {
  const ref = item.worktreePath && (await git(item.worktreePath, ["symbolic-ref", "--quiet", "HEAD"]).catch(() => "")).trim();
  if (item.git.rebaseInProgress || !ref?.startsWith("refs/heads/") || ref === `refs/heads/${item.baseBranch}`) {
    throw new Error("Switch to a delivery branch and finish any in-progress rebase before committing.");
  }
}

export async function advanceFactoryLocalStep(
  ports: FactoryAdvanceLocalStepPorts,
  request: FactoryAdvanceLocalStepRequest,
): Promise<FactoryAdvanceLocalStepResult> {
  const now = ports.now?.() ?? Date.now();
  const git = ports.git ?? defaultThreadGitRunner;
  const item = await ports.readLocalItem(request.projectKey, request.backend, request.threadId);
  if (!item) {
    throw new Error("This local thread is no longer eligible in Factory.");
  }
  if (item.peer) {
    throw new Error(`This thread runs on ${item.peer.instanceLabel}. Advance or open its workflow on that host.`);
  }

  const baseRun: FactoryWorkflowRun = ports.readWorkflowRun(request.backend, request.threadId) ?? {
    backend: request.backend,
    threadId: request.threadId,
    workflowId: item.workflowId,
    done: [],
    resumedGates: [],
    log: [],
    updatedAt: now,
  };
  const appendLog = (
    run: FactoryWorkflowRun,
    entry: Omit<NonNullable<FactoryWorkflowRun["log"]>[number], "at">,
  ): FactoryWorkflowRun => ({
    ...run,
    log: [...(run.log ?? []), { ...entry, at: now }].slice(-24),
    updatedAt: now,
  });

  if (request.override === "hold") {
    const nextRun = appendLog(
      { ...baseRun, heldUntil: now + 24 * 60 * 60 * 1000 },
      { stepId: request.stepId, stepLabel: "Autopilot", event: "note", detail: "Paused Autopilot for this thread" },
    );
    ports.saveWorkflowRun(nextRun);
    return { ok: true, action: "held" };
  }

  if (request.override === "release_hold") {
    const nextRun = appendLog(
      { ...baseRun, heldUntil: undefined },
      { stepId: request.stepId, stepLabel: "Autopilot", event: "note", detail: "Resumed Autopilot for this thread" },
    );
    ports.saveWorkflowRun(nextRun);
    return { ok: true, action: "released_hold" };
  }

  if (request.override === "abort_rebase") {
    if (!item.worktreePath) throw new Error("No local worktree found for this thread.");
    const result = await abortCheckoutRebase(git, item.worktreePath);
    if (!result.ok) throw new Error(result.message);
    return { ok: true, action: "rebase_aborted" };
  }

  if (request.override === "commit_only") {
    if (!item.worktreePath) throw new Error("No local worktree found for this thread.");
    if (item.prMode === "local") await assertLocalDeliveryCommitBranch(ports.git ?? localDeliveryGit, item);
    const result = await commitCheckoutOnly(git, item.worktreePath, {
      message: request.commitMessage ?? "",
      branchName: request.branchName ?? (item.detached ? slugifyBranchName(item.title) : undefined),
    });
    if (!result.ok) throw new Error(result.message);
    const nextRun = appendLog(
      {
        ...baseRun,
        running: undefined,
        failed: undefined,
        done: [
          ...baseRun.done.filter((entry) => entry.stepId !== request.stepId),
          { stepId: request.stepId, headOid: result.headOid, at: now },
        ],
      },
      { stepId: request.stepId, stepLabel: "Commit", event: "passed", headOid: result.headOid, detail: `Committed ${result.commit}` },
    );
    ports.saveWorkflowRun(nextRun);
    return { ok: true, action: "committed", commit: result.commit };
  }

  if (request.override === "open_pr_now") {
    if (item.prMode === "local") throw new Error("This project uses local delivery.");
    const pr = await ports.openLocalPullRequest({
      projectKey: request.projectKey,
      backend: request.backend,
      threadId: request.threadId,
      draft: request.draft,
      branchName: request.branchName,
      ignoreBehindBase: true,
    });
    return { ok: true, action: "opened_pr", prNumber: pr.prNumber, prUrl: pr.prUrl };
  }

  const targetStep = item.plan.find((entry) => entry.step.id === request.stepId);
  if (!targetStep) {
    throw new Error("Workflow step no longer exists for this thread.");
  }
  if (item.prMode === "local" && (request.override === "skip" || request.override === "continue_without_fixing")) {
    throw new Error("Local delivery requires verification and independent review at the current head.");
  }

  if (request.override === "continue_gate") {
    const headOid = item.headOid ?? "";
    if (!headOid) throw new Error("Cannot release gate without a resolved head commit.");
    const pausedStep = item.disposition.pausedAfter?.step ?? targetStep.step;
    const nextRun = appendLog(
      {
        ...baseRun,
        resumedGates: [
          ...baseRun.resumedGates.filter((entry) => entry.stepId !== pausedStep.id),
          { stepId: pausedStep.id, headOid, at: now,
            ...(item.policyKey ? { policyKey: item.policyKey, baseOid: item.git.baseTipCommit } : {}) },
        ],
      },
      { stepId: pausedStep.id, stepLabel: pausedStep.label, event: "gate_resumed", headOid },
    );
    ports.saveWorkflowRun(nextRun);
    return { ok: true, action: "gate_resumed" };
  }

  if (request.override === "skip") {
    const headOid = item.headOid ?? "";
    if (!headOid) {
      throw new Error("Cannot skip step without a resolved head commit.");
    }
    const nextRun = appendLog(
      {
        ...baseRun,
        running: undefined,
        failed: undefined,
        done: [
          ...baseRun.done.filter((entry) => entry.stepId !== targetStep.step.id),
          { stepId: targetStep.step.id, headOid, at: now },
        ],
      },
      { stepId: targetStep.step.id, stepLabel: targetStep.step.label, event: "skipped", headOid },
    );
    ports.saveWorkflowRun(nextRun);
    return { ok: true, action: "skipped" };
  }

  if (request.override === "continue_without_fixing") {
    await ports.declineOpenReviewFindings({
      backend: request.backend,
      threadId: request.threadId,
      reviewId: item.review.reviewId,
      reason: "Operator chose to continue without fixing in Factory.",
    });
    const headOid = item.headOid ?? "";
    const nextRun = appendLog(
      {
        ...baseRun,
        running: undefined,
        failed: undefined,
        done: headOid
          ? [
            ...baseRun.done.filter((entry) => entry.stepId !== targetStep.step.id),
            { stepId: targetStep.step.id, headOid, ...(targetStep.step.badge ? { badge: targetStep.step.badge } : {}), at: now },
          ]
          : baseRun.done,
      },
      { stepId: targetStep.step.id, stepLabel: targetStep.step.label, event: "passed", headOid, detail: "Continued without fixing open findings" },
    );
    ports.saveWorkflowRun(nextRun);
    return { ok: true, action: "continued_without_fixing" };
  }

  // Normal step dispatch: verify stale-click guard (step must still be nextStep).
  if (item.disposition.nextStep && item.disposition.nextStep.step.id !== targetStep.step.id) {
    throw new Error(`Step "${targetStep.step.label}" is no longer the next step. Refresh and try again.`);
  }

  const step = targetStep.step;
  if (step.kind === "verify" || step.kind === "land_local") {
    if (!item.headOid || !item.git.baseTipCommit || item.agentRunning || item.review.status === "running") {
      throw new Error("Wait for an idle worktree and a valid local base.");
    }
    let proof: { headOid: string; baseOid: string };
    let commit: string | undefined;
    if (step.kind === "verify" && ports.verifyLocal) {
      try {
        proof = await ports.verifyLocal(item);
      } catch (error) {
        if (error instanceof FactoryWorkflowAuthorityChanged) throw error;
        const reason = error instanceof Error ? error.message : "Verification failed.";
        ports.saveWorkflowRun(appendLog({ ...baseRun, failed: { stepId: step.id, headOid: item.headOid, reason, at: now } },
          { stepId: step.id, stepLabel: step.label, event: "failed", detail: reason }));
        throw error;
      }
    } else if (step.kind === "land_local" && ports.landLocal && request.landing) {
      const { method, headOid, baseOid } = request.landing;
      if ((method !== "squash" && method !== "fast_forward") || headOid !== item.headOid || baseOid !== item.git.baseTipCommit
        || targetStep.status !== "current" || item.disposition.nextStep?.step.id !== step.id) {
        throw new Error("Local landing clearance changed. Refresh and verify the current head and base.");
      }
      proof = { headOid, baseOid };
      commit = await ports.landLocal(item, request.landing);
    } else {
      throw new Error("This local delivery action is unavailable.");
    }
    ports.saveWorkflowRun(appendLog({
      ...baseRun, running: undefined, failed: undefined,
      done: [...baseRun.done.filter((entry) => entry.stepId !== step.id), { stepId: step.id, ...proof, at: now }],
    }, { stepId: step.id, stepLabel: step.label, event: "passed", headOid: proof.headOid, detail: commit }));
    return { ok: true, action: commit ? "landed_locally" : "verified_locally", ...(commit ? { commit } : {}) };
  }
  if (step.kind === "commit") {
    if (item.prMode === "local") await assertLocalDeliveryCommitBranch(ports.git ?? localDeliveryGit, item);
    const suggestedBranch = item.detached ? ` Create a branch named \`${slugifyBranchName(item.title)}\` first.` : "";
    const prompt = `Commit your current work with a clear conventional commit message.${suggestedBranch} Do not push or open a pull request yet.`;
    const submitted = await ports.submitThreadReply({ backend: request.backend, threadId: request.threadId, prompt });
    ports.saveWorkflowRun(
      appendLog(
        { ...baseRun, running: { stepId: step.id, startedAt: now, turnId: submitted.turnId }, failed: undefined },
        { stepId: step.id, stepLabel: step.label, event: "started", headOid: item.headOid },
      ),
    );
    return { ok: true, action: "sent_commit_prompt" };
  }

  if (step.kind === "review") {
    if (item.review.status === "open" && item.review.open > 0) {
      const findingList = (item.review.findings ?? [])
        .map((finding, index) => `${index + 1}. ${finding.title}`)
        .join("\n");
      const prompt = [
        `Address the ${item.review.open} open managed review ${item.review.open === 1 ? "finding" : "findings"} locally and commit the fixes without pushing yet.`,
        findingList,
        "Settle each tracked finding with `update_review_item`.",
      ].filter(Boolean).join("\n\n");
      const submitted = await ports.submitThreadReply({ backend: request.backend, threadId: request.threadId, prompt });
      ports.saveWorkflowRun(
        appendLog(
          { ...baseRun, running: { stepId: step.id, startedAt: now, turnId: submitted.turnId }, failed: undefined },
          { stepId: step.id, stepLabel: step.label, event: "started", headOid: item.headOid, detail: `Fixing ${item.review.open} findings` },
        ),
      );
      return { ok: true, action: "sent_review_findings" };
    }
    await ports.startManagedReview({ backend: request.backend, threadId: request.threadId, baseBranch: item.baseBranch });
    ports.saveWorkflowRun(
      appendLog(
        { ...baseRun, running: { stepId: step.id, startedAt: now }, failed: undefined },
        { stepId: step.id, stepLabel: step.label, event: "started", headOid: item.headOid },
      ),
    );
    return { ok: true, action: "started_review" };
  }

  if (step.kind === "prompt") {
    const library = ports.readWorkflowLibrary();
    const resolvedPrompt = resolveStepPromptText(step, request.projectKey, library.snippets);
    if (!resolvedPrompt.text.trim()) {
      throw new Error(`Step "${step.label}" has no prompt text configured.`);
    }
    const skillCatalog = await ports.listProjectSkills(request.projectKey).catch(() => undefined);
    const { text: finalPrompt, warnings } = resolveWorkflowPromptSkills({
      text: resolvedPrompt.text,
      harness: request.backend,
      worktreeRoot: item.worktreePath,
      availableSkills: skillCatalog?.skills,
    });
    const submitted = await ports.submitThreadReply({
      backend: request.backend,
      threadId: request.threadId,
      prompt: finalPrompt,
    });
    let nextRun = appendLog(
      { ...baseRun, running: { stepId: step.id, startedAt: now, turnId: submitted.turnId }, failed: undefined },
      { stepId: step.id, stepLabel: step.label, event: "started", headOid: item.headOid },
    );
    for (const warning of warnings) {
      nextRun = appendLog(nextRun, {
        stepId: step.id,
        stepLabel: step.label,
        event: "note",
        detail: warning,
      });
    }
    ports.saveWorkflowRun(nextRun);
    return { ok: true, action: "sent_prompt_step", ...(warnings.length > 0 ? { warnings } : {}) };
  }

  if (step.kind === "rebase") {
    if (item.prMode === "local" && ports.rebaseLocal && !item.git.rebaseInProgress && !item.git.conflictedFiles?.length) {
      await ports.rebaseLocal(item);
      return { ok: true, action: "rebased_locally" };
    }
    const prompt = item.prMode === "local"
      ? `Finish the rebase already in progress onto \`refs/heads/${item.baseBranch}\`. Resolve any conflicts, stage the resolved files, and use git rebase --continue. Leave the worktree clean without fetching or pushing.`
      : `Fetch origin and rebase this branch locally onto \`origin/${item.baseBranch}\`. Resolve any merge conflicts and verify tests still pass, without pushing yet.`;
    const submitted = await ports.submitThreadReply({ backend: request.backend, threadId: request.threadId, prompt });
    ports.saveWorkflowRun(
      appendLog(
        { ...baseRun, running: { stepId: step.id, startedAt: now, turnId: submitted.turnId }, failed: undefined },
        { stepId: step.id, stepLabel: step.label, event: "started", headOid: item.headOid },
      ),
    );
    return { ok: true, action: "sent_rebase_prompt" };
  }

  // open_pr
  const pr = await ports.openLocalPullRequest({
    projectKey: request.projectKey,
    backend: request.backend,
    threadId: request.threadId,
    draft: request.draft ?? (factoryOpenPrAuthority(step) === "auto_draft" || step.draft === true),
    branchName: request.branchName,
  });
  return { ok: true, action: "opened_pr", prNumber: pr.prNumber, prUrl: pr.prUrl };
}
