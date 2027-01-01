import { readFile, realpath } from "node:fs/promises";
import path from "node:path";
import { buildThreadIdentityKey } from "@pwragent/shared/contracts/navigation";
import {
  type AppServerBackendKind,
  type ArchiveThreadCleanupResult,
  WORKTREE_LOCKED_SKIP_REASON,
  type WorktreeLockedKept,
} from "@pwragent/shared/contracts/normalized-app-server";
import {
  defaultThreadMaintenanceRules,
  type ThreadMaintenanceApplyRequest,
  type ThreadMaintenanceArchivedCheckout,
  type ThreadMaintenanceCoverage,
  type ThreadMaintenanceFailure,
  type ThreadMaintenanceHibernateCheckout,
  type ThreadMaintenanceKeptThread,
  type ThreadMaintenanceKeptCheckout,
  type ThreadMaintenanceIdleThread,
  type ThreadMaintenanceProblem,
  type ThreadMaintenanceProject,
  type ThreadMaintenanceRules,
  type ThreadMaintenanceRun,
  type ThreadMaintenanceRunItem,
  type ThreadMaintenanceRunStage,
  type ThreadMaintenanceScan,
  type ThreadMaintenanceScanLane,
  type ThreadMaintenanceScanProgress,
  type ThreadMaintenanceScanStep,
  type ThreadMaintenanceStep,
  type ThreadMaintenanceStepResult,
  type ThreadMaintenanceWorkspace,
  type ThreadMaintenanceSpace,
  THREAD_MAINTENANCE_SCAN_STEPS,
} from "@pwragent/shared/thread-maintenance";
import {
  type DesktopCheckoutHibernationPolicy,
  normalizeCheckoutHibernationPolicy,
} from "@pwragent/shared/checkout-hibernation-policy";
import { type DesktopThreadArchivePolicy } from "@pwragent/shared/thread-archive-policy";
import {
  archiveCandidateKeepReason,
  archiveCandidateLastActivity,
  archiveFamilies,
  keepSubthreadParents,
  MAX_SUBTHREADS_LEFT_BY_ARCHIVE,
  PEER_SUBTHREADS_UNREADABLE,
  isPeerSubthreadKey,
  SUBTHREAD_PARENT_KEEP_REASON,
  subthreadChildren,
  subthreadsFirst,
  type ThreadArchiveCandidate,
} from "./thread-archive-sweeper";
import {
  createMaintenanceProjectResolver,
  inspectMaintenanceWorkspace,
  inspectMaintenanceWorkspaceWithGit,
  type MaintenanceWorkspaceWithGitInspection,
} from "./thread-maintenance-workspace";
import { HIBERNATION_WORKSPACE_KEEP_REASONS, inspectHibernationWorkspace, type HibernationWorkspaceInspection } from "./checkout-hibernation-workspace";
import { HIBERNATION_KEEP_REASONS, hibernatedSnapshotFor, checkoutHibernationLastActivity } from "./checkout-hibernation";
import { CheckoutPathOwners, eventLoopPacer } from "./checkout-path-owners";
import { missingWorktreeRepository } from "./worktree-archive-service";
import { worktreeDirectoryIdentity } from "./worktree-maintenance-registration";
import type { MaintenanceDiscoveryProgress } from "./unreferenced-worktrees";
import type { CargoBuildOutputCandidate, scanCargoBuildOutputs, removeCargoBuildOutput } from "./maintenance-cargo-output";
import { MaintenanceCheckoutOwners, maintenanceKeptThread } from "./maintenance-checkout-owners";
import { CheckoutDirectoryOwners, candidateCheckoutDirectories } from "./thread-owned-checkouts";
import { resolveThreadWorkspaceCwd, withRetainedWorktrees } from "./linked-directory-identity";
import { runMaintenanceItems } from "./maintenance-runner";

/** Failures kept on a scan or run; the rest are counted, not listed. */
const FAILURE_LIMIT = 50;
/** Git inspections in flight at once during a scan. */
const INSPECT_CONCURRENCY = 6;
/** Scans kept for a later apply. A newer scan replaces the oldest. */
const RETAINED_SCANS = 4;
/** Archived checkouts removal cannot act on, with the reason each is kept. */
const UNREMOVABLE_CHECKOUT_REASONS: Partial<Record<ThreadMaintenanceWorkspace["kind"], string>> = {
  notGit: HIBERNATION_WORKSPACE_KEEP_REASONS.notGit,
  inPlace: HIBERNATION_WORKSPACE_KEEP_REASONS.primary,
  missing: HIBERNATION_WORKSPACE_KEEP_REASONS.missing,
};

/** The snapshot cap an operator's over-limit approval grants: 10% above the
 * reviewed size, so ordinary drift does not undo the decision. */
function reviewedSnapshotCap(reviewedBytes: number): number {
  return Math.ceil(reviewedBytes * 11 / 10);
}

export type ArchivedCheckoutAudit = {
  candidates: { backend: string; threadId: string; worktreePath: string }[];
  kept: Record<string, number>;
  emptyFolders: number;
  /** Legacy audit fields. Unidentified checkouts are never offered. */
  unreferenced?: string[];
  unreferencedUnavailable?: string;
  unreferencedTruncated?: boolean;
  inventory?: { roots: string[]; paths: string[]; repositories?: string[]; providers: NonNullable<ThreadMaintenanceCoverage["providers"]>;
    keptPaths?: { path: string; reason: string }[];
    owners?: { path: string; threads: ThreadMaintenanceKeptThread[]; candidates?: ThreadArchiveCandidate[] }[] };
};

export type UnreferencedCheckoutRemoval = {
  removed: { worktreePath: string }[];
  kept: { worktreePath: string; reason: string; lock?: WorktreeLockedKept }[];
  failed: { worktreePath: string; message: string }[];
};

export type ArchivedCheckoutRemoval = {
  removed: { worktreePath: string }[];
  kept: { worktreePath: string; reason: string; lock?: WorktreeLockedKept }[];
  failed: { worktreePath: string; message: string }[];
  emptyFoldersRemoved: number;
  emptyFoldersFailed: { worktreePath: string; message: string }[];
};

export type ThreadMaintenanceDeps = {
  getPolicy: () => DesktopThreadArchivePolicy;
  snapshotLimitBytes: number;
  listCandidates: (onProgress?: (progress: MaintenanceDiscoveryProgress) => void) => Promise<ThreadArchiveCandidate[]>;
  /** This machine's threads' sub-threads on peers, by parent identity key. */
  listPeerSubthreads?: () => Promise<ReadonlyMap<string, readonly string[]>>;
  resolveProject?: ReturnType<typeof createMaintenanceProjectResolver>;
  refreshCandidate: (candidate: ThreadArchiveCandidate, options?: { deferOwnership?: boolean }) => Promise<ThreadArchiveCandidate>;
  isBusy: (candidate: ThreadArchiveCandidate) => boolean;
  /** Read-only discovery of archived threads' checkouts still on disk. */
  auditArchivedCheckouts: (onProgress?: (progress: MaintenanceDiscoveryProgress) => void) => Promise<ArchivedCheckoutAudit>;
  /** Allocation only, never snapshot size or predicted space recovery. */
  measureAllocation?: (checkout: string, signal: AbortSignal) => Promise<ThreadMaintenanceSpace | undefined>;
  isCheckoutOnDisk?: (checkout: string) => Promise<boolean>;
  buildOutputs?: { scan: typeof scanCargoBuildOutputs; remove: typeof removeCargoBuildOutput };
  /** Archive one reviewed family as an operator archive. Resolves false when
   * cancelled; when archived, may list the worktrees it kept because Git has
   * them locked by someone else. */
  archiveFamily: (family: ThreadArchiveCandidate[], options: {
    preserveWorktrees: boolean;
    /** A one-run approval to snapshot past the normal limit. */
    snapshotLimit?: { worktreePath: string; bytes: number };
  }) => Promise<boolean | { lockedWorktrees: WorktreeLockedKept[] }>;
  /** Remove only the listed archived checkouts, plus empty folders when asked. */
  removeArchivedCheckouts: (selection: { worktreePaths: string[]; emptyFolders: boolean;
    /** One-run approvals to snapshot past the normal limit, by checkout. */
    snapshotLimits?: { worktreePath: string; bytes: number }[];
    /** The operator's approvals to unlock someone else's lock, by checkout, with the lock text they saw. */
    unlockApprovals?: { worktreePath: string; lockReason: string }[] }, options?: {
    onItem: (item: Pick<ThreadMaintenanceRunItem, "status" | "stage" | "reason" | "detail" | "lockReason"> & { path: string }) => void;
    stopped: () => boolean;
  }) => Promise<ArchivedCheckoutRemoval>;
  /** Legacy dependency retained for callers; never invoked. */
  removeUnreferencedCheckouts?: (worktreePaths: string[]) => Promise<UnreferencedCheckoutRemoval>;
  /** True only inside a worktree root that PwrAgent or Codex manages. */
  isManagedCheckoutPath: (worktreePath: string) => boolean;
  trashItem: (absolutePath: string) => Promise<void>;
  inspectWorkspace?: typeof inspectMaintenanceWorkspace;
  /** Idle checkout hibernation, reviewed. Absent: the step finds nothing. */
  hibernation?: CheckoutHibernationReviewDeps;
  /** Retain one archive-cleanup batch across the whole maintenance run. */
  withBatch?: <T>(work: () => Promise<T>) => Promise<T>;
  now?: () => number;
  newId?: () => string;
  onRun?: (run: ThreadMaintenanceRun) => void;
  onError?: (error: unknown, context: Record<string, unknown>) => void;
};

/** The same rules and probe as the hourly hibernation sweep. */
export type CheckoutHibernationReviewDeps = {
  getPolicy: () => DesktopCheckoutHibernationPolicy;
  /** The candidate's checkout, and why the rules keep it, from thread state.
   * No target: the thread has no checkout hibernation could remove. */
  keepReason: (candidate: ThreadArchiveCandidate, candidates: readonly ThreadArchiveCandidate[],
    policy: DesktopCheckoutHibernationPolicy, now: number, owners: CheckoutPathOwners<ThreadArchiveCandidate>) => {
      target?: string; keep?: string;
    };
  inspect: (worktreePath: string, policy: DesktopCheckoutHibernationPolicy, signal: AbortSignal) => Promise<HibernationWorkspaceInspection>;
  /** Re-checks everything, then hibernates. True when hibernated, false when
   * cancelled, or the reason it was kept. */
  hibernate: (candidate: ThreadArchiveCandidate, policy: DesktopCheckoutHibernationPolicy,
    onStage?: (stage: ThreadMaintenanceRunStage) => void, coOwners?: readonly ThreadArchiveCandidate[]) => Promise<boolean | string>;
};

/** The registry hooks the hibernate step uses. */
export type CheckoutHibernationReviewHost = {
  getCheckoutHibernationPolicy: () => DesktopCheckoutHibernationPolicy;
  checkoutHibernationKeepReason: CheckoutHibernationReviewDeps["keepReason"];
  hibernateReviewedCheckout: CheckoutHibernationReviewDeps["hibernate"];
};

/** The hibernate step's deps: the registry's rules, then the sweep's own
 * Git probe at hibernation's snapshot limit. */
export function checkoutHibernationReviewDeps(host: () => CheckoutHibernationReviewHost): CheckoutHibernationReviewDeps {
  return {
    getPolicy: () => host().getCheckoutHibernationPolicy(),
    keepReason: (candidate, candidates, policy, now, owners) =>
      host().checkoutHibernationKeepReason(candidate, candidates, policy, now, owners),
    inspect: async (worktreePath, policy, signal) => await inspectHibernationWorkspace(worktreePath, {
      signal, limitBytes: policy.maxSnapshotMb * 1024 * 1024, removeRebuildableOutput: policy.removeRebuildableOutput,
    }),
    hibernate: async (candidate, policy, onStage, coOwners) =>
      await host().hibernateReviewedCheckout(candidate, policy, onStage, coOwners),
  };
}

type OwnedBuildOutput = CargoBuildOutputCandidate & { owners: ThreadArchiveCandidate[] };

type ReviewedFamily = {
  family: ThreadArchiveCandidate[];
  row: ThreadMaintenanceIdleThread;
  project: string;
  gitDirectories?: Map<string, string>;
};

type RetainedScan = {
  scan: ThreadMaintenanceScan;
  /** Every thread the scan read, for the hibernation step. */
  candidates?: ThreadArchiveCandidate[];
  /** Each root's project, as the archive step resolved it. */
  projects: Map<string, string | undefined>;
  hibernate: Map<string, { candidate: ThreadArchiveCandidate; row: ThreadMaintenanceHibernateCheckout; coOwners?: ThreadArchiveCandidate[] }>;
  /** Hibernation's settings as the review ran them. The run uses these, not
   * whatever Settings says by then. */
  hibernatePolicy?: DesktopCheckoutHibernationPolicy;
  /** Direct, non-archived sub-threads per parent key, at scan time. */
  subthreads: Map<string, string[]>;
  families: Map<string, ReviewedFamily>;
  checkouts: Map<string, ThreadMaintenanceArchivedCheckout>;
  orphanIdentities: Map<string, { directoryId: string; gitDirectory: string }>;
  buildOutputs: Map<string, OwnedBuildOutput>;
  outputClassification: Map<string, Promise<{
    totals: NonNullable<ThreadMaintenanceSpace["rebuildableOutput"]>;
    outputs: OwnedBuildOutput[];
  }>>;
  allocation: Map<string, Promise<ThreadMaintenanceSpace | undefined>>;
};

/** The worktrees an archive kept because Git has them locked by someone else. */
export function lockedWorktreesKeptBy(cleanup: readonly ArchiveThreadCleanupResult[]): WorktreeLockedKept[] {
  return cleanup.flatMap((item) => item.kept && !item.removedWorktree ? [item.kept] : []);
}

/**
 * Effective `settledAt` for a candidate: its own `overlay.settledAt` when not
 * pinned. Settlement is stored per thread, so an unsettled child of a settled
 * parent is not treated as settled.
 */
export function effectiveCandidateSettledAt(
  candidate: Pick<ThreadArchiveCandidate, "thread" | "overlay">,
  _byKey?: ReadonlyMap<string, Pick<ThreadArchiveCandidate, "thread" | "overlay">>,
): number | undefined {
  if (candidate.overlay?.pinnedRank !== undefined) return undefined;
  const settledAt = candidate.overlay?.settledAt;
  return settledAt !== undefined && Number.isFinite(settledAt) ? settledAt : undefined;
}

/**
 * Keep-order comparator for `count` mode (`keepPerProject`): unsettled threads
 * stay ahead of settled threads, so settled threads are offered first as
 * archive candidates. Within each group, newer activity (or more recent
 * settle) stays first so the oldest candidates drop past the keep limit first.
 */
export function compareMaintenanceKeepPriority(
  left: { settledAt?: number; lastActivityAt: number; threadId: string },
  right: { settledAt?: number; lastActivityAt: number; threadId: string },
): number {
  const leftSettled = left.settledAt !== undefined;
  const rightSettled = right.settledAt !== undefined;
  if (leftSettled !== rightSettled) return leftSettled ? 1 : -1;
  if (leftSettled && rightSettled && left.settledAt !== right.settledAt) {
    return right.settledAt! - left.settledAt!;
  }
  return right.lastActivityAt - left.lastActivityAt
    || left.threadId.localeCompare(right.threadId);
}

/**
 * Offer-order comparator for `project.idle` archive candidates: settled
 * threads appear first (oldest settled first, then longest idle), followed by
 * unsettled threads (longest idle first).
 */
export function compareMaintenanceIdleOfferOrder(
  left: Pick<ThreadMaintenanceIdleThread, "settledAt" | "lastActivityAt" | "threadId">,
  right: Pick<ThreadMaintenanceIdleThread, "settledAt" | "lastActivityAt" | "threadId">,
): number {
  const leftSettled = left.settledAt !== undefined;
  const rightSettled = right.settledAt !== undefined;
  if (leftSettled !== rightSettled) return leftSettled ? -1 : 1;
  if (leftSettled && rightSettled && left.settledAt !== right.settledAt) {
    return left.settledAt! - right.settledAt!;
  }
  return left.lastActivityAt - right.lastActivityAt
    || left.threadId.localeCompare(right.threadId);
}

type MaintenanceRunState = Omit<ThreadMaintenanceRun, "current"> & {
  current?: ThreadMaintenanceRun["current"] | (() => NonNullable<ThreadMaintenanceRun["current"]>);
};

/**
 * The reviewed counterpart of the hourly sweep, used by the Thread maintenance
 * dialog and the agent tool. A scan reads state and changes nothing. An apply
 * acts only on items from one retained scan, re-checks each item first, and
 * never lets one item's failure stop the others or the next step.
 */
export class ThreadMaintenanceService {
  private readonly scans = new Map<string, RetainedScan>();
  private run?: MaintenanceRunState;
  private observedRun?: ThreadMaintenanceRun;
  private revision = 0;
  private running?: Promise<ThreadMaintenanceRun>;
  private readonly abort = new AbortController();
  private runNoticeTimer?: ReturnType<typeof setTimeout>;
  private lastRunNoticeAt = 0;

  constructor(private readonly deps: ThreadMaintenanceDeps) {}

  getRun(): ThreadMaintenanceRun | undefined {
    if (!this.run || this.observedRun) return this.observedRun;
    const { current, items } = this.run;
    // Rows are replaced on change. Only materialize progress for an observed revision.
    return this.observedRun = { ...this.run, current: typeof current === "function" ? current() : current,
      ...(items && this.run.running ? { items: [...items] } : {}) };
  }

  getScan(scanId: string): ThreadMaintenanceScan | undefined {
    return this.scans.get(scanId)?.scan;
  }

  stop(): void {
    if (this.run?.running) this.publish({ ...this.run, stopRequested: true });
  }

  dispose(): void {
    this.abort.abort();
    if (this.runNoticeTimer) clearTimeout(this.runNoticeTimer);
    this.runNoticeTimer = undefined;
  }

  /** Reads the requested steps, or every step. `onProgress` hears where the
   * scan is as it goes; a step the scan does not read comes back empty.
   * `scanId` names the retained scan, so a caller can name a scan before it
   * finishes. Omitted, the service picks one. */
  async scan(
    request: {
      rules?: Partial<ThreadMaintenanceRules>;
      projectKey?: string;
      scanId?: string;
      steps?: readonly ThreadMaintenanceScanStep[];
      /** Idle days for this scan's hibernate step, in place of Settings'. */
      hibernateIdleDays?: number;
    } = {},
    options: { onProgress?: (progress: ScanProgressSnapshot) => void } = {},
  ): Promise<ThreadMaintenanceScan> {
    const now = this.now();
    const steps = THREAD_MAINTENANCE_SCAN_STEPS.filter((step) => !request.steps || request.steps.includes(step));
    const progress = new ScanProgress(steps, options.onProgress);
    const policy = this.deps.getPolicy();
    const rules = normalizeRules({ ...defaultThreadMaintenanceRules(policy), ...request.rules });
    const failures: ThreadMaintenanceFailure[] = [];
    const fail = (step: ThreadMaintenanceStep, error: unknown, details: { path?: string; threadId?: string } = {}) => {
      this.deps.onError?.(error, { step, ...details });
      if (failures.length < FAILURE_LIMIT) failures.push({ step, message: errorMessage(error), ...details });
    };
    const retained: RetainedScan = {
      scan: undefined as unknown as ThreadMaintenanceScan,
      families: new Map(),
      checkouts: new Map(),
      orphanIdentities: new Map(),
      buildOutputs: new Map(), outputClassification: new Map(),
      subthreads: new Map(),
      projects: new Map(),
      hibernate: new Map(),
      allocation: new Map(),
    };
    const threads = steps.includes("threads") || steps.includes("hibernate")
      ? await this.scanThreads(rules, policy, now, request.projectKey, retained, fail, progress, steps.includes("threads"))
      : { checked: 0, projects: [], kept: {} };
    // After archive, so each row can say which archive row also takes it.
    const hibernate = steps.includes("hibernate")
      ? await this.scanHibernation(now, request.projectKey, retained, fail, progress, request.hibernateIdleDays)
      : undefined;
    const checkouts = steps.includes("checkouts")
      ? await this.scanCheckouts(rules, request.projectKey, retained, fail, progress)
      : { items: [], kept: {}, emptyFolders: 0 };
    const scan: ThreadMaintenanceScan = {
      scanId: request.scanId ?? this.newId(),
      startedAt: now,
      finishedAt: this.now(),
      rules,
      ...(request.projectKey ? { projectKey: request.projectKey } : {}),
      ...(request.steps ? { steps } : {}),
      spaceSource: this.deps.measureAllocation ? "filesystem" : "none",
      threads,
      ...(hibernate ? { hibernate } : {}),
      checkouts,
      expired: { enabled: policy.retentionDays > 0, retentionDays: policy.retentionDays },
      failures,
    };
    retained.scan = scan;
    this.scans.set(scan.scanId, retained);
    while (this.scans.size > RETAINED_SCANS) this.scans.delete(this.scans.keys().next().value!);
    return scan;
  }

  /** Starts a run, or throws when one is running or the scan is gone.
   * Progress goes to onRun; `done` resolves with the finished run. */
  start(request: ThreadMaintenanceApplyRequest): { run: ThreadMaintenanceRun; done: Promise<ThreadMaintenanceRun> } {
    if (this.running) throw new Error("Thread maintenance is already running.");
    const retained = this.scans.get(request.scanId);
    if (!retained) throw new Error("That scan is no longer available. Scan again.");
    this.publish({
      runId: this.newId(), revision: 0, scanId: request.scanId, running: true, startedAt: this.now(),
      steps: [], problems: [],
    });
    const run = this.getRun()!;
    const done = (this.deps.withBatch
      ? this.deps.withBatch(() => this.execute(request, retained))
      : this.execute(request, retained)).finally(() => { this.running = undefined; });
    this.running = done;
    return { run, done };
  }

  async apply(request: ThreadMaintenanceApplyRequest): Promise<ThreadMaintenanceRun> {
    return await this.start(request).done;
  }

  private async scanThreads(
    rules: ThreadMaintenanceRules,
    policy: DesktopThreadArchivePolicy,
    now: number,
    projectFilter: string | undefined,
    retained: RetainedScan,
    fail: (step: ThreadMaintenanceStep, error: unknown, details?: { path?: string; threadId?: string }) => void,
    progress: ScanProgress,
    /** False when only the hibernate step needs the thread list. */
    evaluate: boolean,
  ): Promise<ThreadMaintenanceScan["threads"]> {
    const result: ThreadMaintenanceScan["threads"] = { checked: 0, projects: [], kept: {} };
    let candidates: ThreadArchiveCandidate[];
    progress.list(evaluate ? "threads" : "hibernate");
    try { candidates = await this.deps.listCandidates((update) => progress.discovery(update)); }
    catch (error) {
      fail("threads", error);
      return { ...result, skipped: "Threads could not be listed" };
    }
    retained.candidates = candidates;
    if (!evaluate) return result;
    // Unread peer sub-threads could belong to any parent, so offer nothing.
    let peerSubthreads: ReadonlyMap<string, readonly string[]> | undefined;
    try { peerSubthreads = await this.deps.listPeerSubthreads?.(); }
    catch (error) {
      fail("threads", error);
      return { ...result, skipped: PEER_SUBTHREADS_UNREADABLE };
    }
    // The dialog's own rules start from the archive settings.
    const reviewPolicy: DesktopThreadArchivePolicy = { ...policy,
      mode: rules.mode, keepPerProject: rules.keepPerProject, inactivityDays: rules.inactivityDays };
    const groupFor = archiveFamilies(candidates);
    retained.subthreads = subthreadChildren(candidates, peerSubthreads);
    const projects = new Map<string, ThreadMaintenanceProject>();
    const projectFor = (key: string): ThreadMaintenanceProject => {
      let project = projects.get(key);
      if (!project) {
        project = { key, label: path.basename(key) || key, path: key, idle: [], kept: {} };
        projects.set(key, project);
      }
      return project;
    };
    const keep = (project: ThreadMaintenanceProject | undefined, reason: string) => {
      result.kept[reason] = (result.kept[reason] ?? 0) + 1;
      if (project) project.kept[reason] = (project.kept[reason] ?? 0) + 1;
    };
    const candidateByKey = new Map(
      candidates.map((candidate) => [
        buildThreadIdentityKey(candidate.thread.source, candidate.thread.id),
        candidate,
      ]),
    );
    const roots = candidates.filter((candidate) => !candidate.thread.codexNativeSubAgent);
    type Evaluated = { gitDirectories?: Map<string, string>; root: ThreadArchiveCandidate; family: ThreadArchiveCandidate[]; project?: string;
      settledAt?: number; reason?: string; workspace?: ThreadMaintenanceWorkspace; worktreePath?: string; branch?: string };
    const resolveProject = this.deps.resolveProject ?? createMaintenanceProjectResolver(this.abort.signal);
    const inspections = new Map<string, Promise<MaintenanceWorkspaceWithGitInspection>>();
    progress.check("threads", roots.length);
    const evaluated = await mapLimit(roots, INSPECT_CONCURRENCY, progress.track((root) => root.thread.title, async (root, lane): Promise<Evaluated | undefined> => {
      if (this.abort.signal.aborted) return undefined;
      const family = groupFor(root);
      let project: string | undefined;
      try {
        lane({ detail: "Finding its project" });
        project = await resolveProject(root);
        retained.projects.set(buildThreadIdentityKey(root.thread.source, root.thread.id), project);
      } catch (error) {
        fail("threads", error, { threadId: root.thread.id });
        return undefined;
      }
      if (projectFilter && (!project || path.resolve(project) !== path.resolve(projectFilter))) return undefined;
      const listed = familyKeepReason(family, now, reviewPolicy, this.deps.isBusy);
      if (listed) return { root, family, project, reason: listed };
      try {
        lane({ detail: "Reading Git status" });
        const inspection = await this.inspectFamily(family, rules, { inspections });
        if (inspection.keep !== undefined) return { root, family, project, reason: inspection.keep };
        const settledAt = effectiveCandidateSettledAt(root, candidateByKey);
        return { root, family, project, settledAt, ...inspection };
      } catch (error) {
        fail("threads", error, { threadId: root.thread.id });
        return undefined;
      }
    }));
    const eligible = new Map<string, (Evaluated & { lastActivityAt: number })[]>();
    for (const item of evaluated) {
      if (!item) continue;
      result.checked += 1;
      if (!item.project) {
        keep(undefined, "Project unknown");
        continue;
      }
      const project = projectFor(item.project);
      if (item.reason) keep(project, item.reason);
      else {
        let group = eligible.get(item.project);
        if (!group) eligible.set(item.project, group = []);
        group.push({ ...item, lastActivityAt: archiveCandidateLastActivity(item.root) });
      }
    }
    for (const [key, group] of eligible) {
      const project = projectFor(key);
      // Offer settled threads ahead of unsettled threads when slicing to keepPerProject.
      group.sort((a, b) => compareMaintenanceKeepPriority(
        { settledAt: a.settledAt, lastActivityAt: a.lastActivityAt, threadId: a.root.thread.id },
        { settledAt: b.settledAt, lastActivityAt: b.lastActivityAt, threadId: b.root.thread.id },
      ));
      const idle = rules.mode === "count" ? group.slice(rules.keepPerProject) : group;
      if (rules.mode === "count") {
        for (let index = 0; index < Math.min(group.length, rules.keepPerProject); index++) keep(project, "Within the per-project limit");
      }
      for (const item of idle) {
        const row: ThreadMaintenanceIdleThread = {
          backend: item.root.thread.source,
          threadId: item.root.thread.id,
          title: item.root.thread.title,
          ...(item.branch ? { branch: item.branch } : {}),
          ...(item.worktreePath ? { worktreePath: item.worktreePath } : {}),
          lastActivityAt: item.lastActivityAt,
          ...(item.settledAt !== undefined ? { settledAt: item.settledAt } : {}),
          subThreads: item.family.length - 1,
          workspace: item.workspace!,
        };
        project.idle.push(row);
        retained.families.set(buildThreadIdentityKey(row.backend as AppServerBackendKind, row.threadId), {
          family: item.family, row, project: key, gitDirectories: item.gitDirectories,
        });
      }
    }
    // A parent stays when archiving it would scatter 3 or more sub-threads.
    // Its idle children are still offered; archiving them keeps their place.
    const idleKeys = new Set(retained.families.keys());
    const keptParents = new Set<ThreadMaintenanceIdleThread>();
    for (const key of keepSubthreadParents(idleKeys, retained.subthreads)) {
      keptParents.add(retained.families.get(key)!.row);
      retained.families.delete(key);
    }
    if (keptParents.size) {
      for (const project of projects.values()) {
        project.idle = project.idle.filter((row) => {
          if (!keptParents.has(row)) return true;
          keep(project, SUBTHREAD_PARENT_KEEP_REASON);
          return false;
        });
      }
    }
    result.projects = [...projects.values()]
      .filter((project) => project.idle.length || Object.keys(project.kept).length)
      .sort((a, b) => b.idle.length - a.idle.length || a.label.localeCompare(b.label));
    for (const project of result.projects) project.idle.sort(compareMaintenanceIdleOfferOrder);
    return result;
  }

  /** Idle threads whose checkout can hibernate. The review is an explicit
   * request, so it runs whether or not the hourly sweep does; every other
   * rule is the sweep's own. */
  private async scanHibernation(
    now: number,
    projectFilter: string | undefined,
    retained: RetainedScan,
    fail: (step: ThreadMaintenanceStep, error: unknown, details?: { path?: string; threadId?: string }) => void,
    progress: ScanProgress,
    idleDaysOverride?: number,
  ): Promise<ThreadMaintenanceScan["hibernate"]> {
    const deps = this.deps.hibernation;
    if (!deps) return undefined;
    let settings: DesktopCheckoutHibernationPolicy;
    try { settings = deps.getPolicy(); }
    catch (error) {
      fail("hibernate", error);
      return undefined;
    }
    // The run hibernates under this policy too, so it keeps the reviewed idle days.
    const policy = normalizeCheckoutHibernationPolicy({ ...settings, enabled: true,
      ...(idleDaysOverride !== undefined ? { idleDays: idleDaysOverride } : {}) });
    retained.hibernatePolicy = policy;
    const result: NonNullable<ThreadMaintenanceScan["hibernate"]> = {
      idleDays: policy.idleDays, maxSnapshotMb: policy.maxSnapshotMb, removeRebuildableOutput: policy.removeRebuildableOutput,
      checked: 0, items: [], notIdleYet: 0, kept: {},
    };
    const candidates = retained.candidates;
    if (!candidates) return { ...result, skipped: "Threads could not be listed" };
    const keep = (reason: string) => { result.kept[reason] = (result.kept[reason] ?? 0) + 1; };
    // Threads the archive step offers are listed too, marked with the archive
    // row that takes them: the operator may not archive them, or may run
    // this step alone. The dialog hides a row once its archive is chosen.
    const archivedWith = new Map<string, string>();
    for (const [rootKey, { family }] of retained.families) {
      for (const member of family) archivedWith.set(buildThreadIdentityKey(member.thread.source, member.thread.id), rootKey);
    }
    // A native child can own an independent checkout even when its parent
    // lives elsewhere. Shared-checkout protection decides whether it stays.
    const roots = candidates;
    const measuredPaths = new Map<string, ThreadMaintenanceSpace | undefined>();
    const excluded = new Map<string, { count: number; paths: Set<string> }>();
    const exclude = (reason: string, target?: string) => {
      const item = excluded.get(reason) ?? { count: 0, paths: new Set<string>() };
      if (!target || !item.paths.has(target)) item.count += 1;
      if (target) item.paths.add(target);
      excluded.set(reason, item);
    };
    // One owner index for this scan's list; the apply re-checks sharing
    // against a fresh list before each removal.
    const owners = new CheckoutPathOwners<ThreadArchiveCandidate>(candidates);
    // Who uses each checkout or a directory inside it, read once for this
    // scan's list. Removing a build output re-reads its owners fresh.
    const checkoutOwners = new CheckoutDirectoryOwners(candidates);
    // A candidate kept on thread state awaits nothing, so a long run of
    // them would hold the event loop through promise continuations alone.
    const pace = eventLoopPacer();
    // The list holds every thread, archived ones included, because sharing
    // is decided against all of them. Only a thread with a worktree on disk
    // is eligible. One with no worktree recorded, a missing checkout or a
    // hibernated one is ignored: not counted, checked or reported as kept.
    // The archived-checkout step reads its own inventory, so a thread left
    // out here is still offered there.
    progress.list("hibernate");
    let found = 0;
    type OnDisk = { candidate: ThreadArchiveCandidate; target: string; reason?: string };
    const resolveProject = this.deps.resolveProject ?? createMaintenanceProjectResolver(this.abort.signal);
    const listedRoots = await mapLimit(roots, INSPECT_CONCURRENCY, async (candidate): Promise<OnDisk | undefined> => {
      if (this.abort.signal.aborted) return undefined;
      await pace();
      if (this.abort.signal.aborted) return undefined;
      try {
        const { target, keep: reason } = deps.keepReason(candidate, candidates, policy, now, owners);
        if (!target) return undefined;
        if (hibernatedSnapshotFor(candidate) || reason === HIBERNATION_KEEP_REASONS.alreadyHibernated) return undefined;
        if (this.deps.isCheckoutOnDisk && !await this.deps.isCheckoutOnDisk(target)) return undefined;
        // The project read can reach Git, so only an eligible thread pays for it.
        if (projectFilter) {
          const key = buildThreadIdentityKey(candidate.thread.source, candidate.thread.id);
          const project = retained.projects.has(key) ? retained.projects.get(key) : await resolveProject(candidate);
          if (!project || path.resolve(project) !== path.resolve(projectFilter)) return undefined;
        }
        progress.discovery({ detail: "Finding idle checkouts on disk", found: ++found });
        return { candidate, target, reason };
      } catch (error) {
        fail("hibernate", error, { threadId: candidate.thread.id });
        return undefined;
      }
    });
    // Settled co-owners of one checkout are all eligible for the same path.
    // Offer one representative row per checkout, preferring a top-level parent
    // over a sub-thread, so the review never lists the same worktree twice.
    const eligibleRank = (item: OnDisk): number =>
      (item.candidate.overlay?.parentThreadId || item.candidate.thread.codexNativeSubAgent ? 2 : 0)
      + (item.candidate.thread.source === "claude" ? 1 : 0);
    const bestEligibleByPath = new Map<string, OnDisk>();
    for (const item of listedRoots) {
      if (!item || item.reason !== undefined) continue;
      const canonical = path.resolve(item.target);
      const existing = bestEligibleByPath.get(canonical);
      if (!existing
        || eligibleRank(item) < eligibleRank(existing)
        || (eligibleRank(item) === eligibleRank(existing)
          && item.candidate.thread.id.localeCompare(existing.candidate.thread.id) < 0)) {
        bestEligibleByPath.set(canonical, item);
      }
    }
    // Drop every non-representative co-owner for a path that already has an
    // eligible winner (including native sub-agents whose own keep reason is
    // non-undefined), so one checkout is never both offered and excluded.
    const onDisk = listedRoots.filter((item): item is OnDisk => {
      if (!item) return false;
      const winner = bestEligibleByPath.get(path.resolve(item.target));
      return winner ? winner === item : true;
    });
    const checkoutSpaces = new Map<string, Promise<ThreadMaintenanceSpace | undefined>>();
    progress.check("hibernate", onDisk.length);
    const evaluated = await mapLimit(onDisk, INSPECT_CONCURRENCY, progress.track(({ candidate }) => candidate.thread.title, async ({ candidate, target, reason }, lane) => {
      if (this.abort.signal.aborted) return undefined;
      try {
        let pending = checkoutSpaces.get(target);
        if (!pending) {
          pending = this.ownedCheckoutSpace(target, checkoutOwners.owners(target), retained, lane);
          checkoutSpaces.set(target, pending);
        }
        const space = await pending;
        measuredPaths.set(target, space);
        if (reason) { exclude(reason, target); return { keep: reason }; }
        lane({ detail: "Reading changes to save" });
        const inspection = await deps.inspect(target, policy, this.abort.signal);
        if (inspection.keep !== undefined) { exclude(inspection.keep, target); return { keep: inspection.keep }; }
        const directory = candidate.thread.linkedDirectories.find((item) => item.worktreePath === target);
        const row: ThreadMaintenanceHibernateCheckout = {
          backend: candidate.thread.source,
          threadId: candidate.thread.id,
          title: candidate.thread.title,
          ...(directory?.gitBranch ? { branch: directory.gitBranch } : {}),
          worktreePath: target,
          lastActivityAt: checkoutHibernationLastActivity(candidate),
          files: inspection.files,
          bytes: inspection.bytes,
          ...(space ? { space } : {}),
          ...(inspection.removedOutput?.length ? { removedOutput: inspection.removedOutput } : {}),
        };
        const archiveKey = archivedWith.get(buildThreadIdentityKey(candidate.thread.source, candidate.thread.id));
        if (archiveKey) row.archiveKey = archiveKey;
        const coOwners = owners.coOwners(candidate, target);
        return { row, candidate, ...(coOwners.length ? { coOwners } : {}) };
      } catch (error) {
        fail("hibernate", error, { threadId: candidate.thread.id });
        return undefined;
      }
    }));
    let notIdleYet = 0;
    for (const item of evaluated) {
      if (!item) continue;
      result.checked += 1;
      if ("keep" in item && item.keep === HIBERNATION_KEEP_REASONS.recentlyActive) {
        notIdleYet += 1;
        continue;
      }
      if ("keep" in item) {
        keep(item.keep!);
        continue;
      }
      result.items.push(item.row);
      retained.hibernate.set(buildThreadIdentityKey(item.candidate.thread.source, item.candidate.thread.id), item);
    }
    result.notIdleYet = notIdleYet;
    result.coverage = allocationCoverage(measuredPaths, providerCounts(candidates.map((item) => item.thread.source)), undefined,
      [...excluded].map(([reason, item]) => ({ reason, count: item.count, paths: [...item.paths] })), now,
      MaintenanceCheckoutOwners.fromCandidates(candidates));
    // Longest idle first, as the archive review lists its rows.
    result.items.sort((a, b) => a.lastActivityAt - b.lastActivityAt);
    return result;
  }

  /** The family's combined workspace state: any keep reason wins, then the
   * largest change, so a family is only as safe as its riskiest checkout. */
  private async inspectFamily(
    family: ThreadArchiveCandidate[],
    rules: ThreadMaintenanceRules,
    options: { inspections: Map<string, Promise<MaintenanceWorkspaceWithGitInspection>> } | { reviewed: ReviewedFamily },
  ): Promise<{ keep: string } | { keep?: undefined; workspace: ThreadMaintenanceWorkspace; worktreePath?: string;
    branch?: string; gitDirectories?: Map<string, string> }> {
    const paths = new Map<string, string | undefined>();
    for (const member of family) {
      for (const directory of archiveDirectories(member)) {
        const cwd = directory.worktreePath ?? directory.path;
        if (!cwd.trim()) return { keep: "Workspace unknown" };
        if (!paths.has(cwd)) paths.set(cwd, directory.gitBranch);
      }
    }
    if (!paths.size) return { workspace: { kind: "notGit" } };
    const inspect = this.deps.inspectWorkspace ?? inspectMaintenanceWorkspaceWithGit;
    const inspections = "inspections" in options ? options.inspections : undefined;
    let gitDirectories: Map<string, string> | undefined;
    let worst: { workspace: ThreadMaintenanceWorkspace; worktreePath: string } | undefined;
    for (const cwd of paths.keys()) {
      // Only discovery shares reads. Apply rechecks each family immediately before archive.
      let pending = inspections?.get(cwd);
      if (!pending) {
        pending = inspect(cwd, {
          signal: this.abort.signal, limitBytes: this.deps.snapshotLimitBytes,
          rebuildableOutputIsClean: rules.rebuildableOutputIsClean,
        });
        inspections?.set(cwd, pending);
      }
      const inspection = await pending;
      if (inspection.keep !== undefined) return { keep: inspection.keep };
      // The project covers the active checkout. Retained and child checkouts
      // can belong to other repositories, so retain their own Git evidence.
      const key = path.normalize(cwd);
      const gitDirectory = inspection.git && path.normalize(inspection.git.gitDirectory);
      if ("reviewed" in options) {
        const { reviewed } = options;
        if (gitDirectory !== reviewed.gitDirectories?.get(key)) return { keep: "Workspace changed since the scan" };
        // Only one checkout appears in the review, even when several are over.
        if (inspection.workspace.kind === "overLimit" && reviewed.row.workspace.kind === "overLimit"
          && (!reviewed.row.worktreePath || key !== path.normalize(reviewed.row.worktreePath))) {
          return { keep: "Another checkout is over the snapshot limit" };
        }
      } else if (gitDirectory) {
        (gitDirectories ??= new Map()).set(key, gitDirectory);
      }
      if (!worst || workspaceRank(inspection.workspace) > workspaceRank(worst.workspace)) {
        worst = { workspace: inspection.workspace, worktreePath: cwd };
      }
    }
    return { ...worst!, branch: paths.get(worst!.worktreePath), gitDirectories };
  }

  private async scanCheckouts(
    rules: ThreadMaintenanceRules,
    projectFilter: string | undefined,
    retained: RetainedScan,
    fail: (step: ThreadMaintenanceStep, error: unknown, details?: { path?: string; threadId?: string }) => void,
    progress: ScanProgress,
  ): Promise<ThreadMaintenanceScan["checkouts"]> {
    let audit: ArchivedCheckoutAudit;
    progress.list("checkouts");
    try { audit = await this.deps.auditArchivedCheckouts((update) => progress.discovery(update)); }
    catch (error) {
      fail("checkouts", error);
      return { items: [], kept: {}, emptyFolders: 0, skipped: "Archived checkouts could not be read" };
    }
    const measuredPaths = new Map<string, ThreadMaintenanceSpace | undefined>();
    const ownership = new Map(audit.inventory?.owners?.map((item) => [item.path, item]));
    const ownedPaths = [...new Set(audit.inventory?.owners?.filter((item) => item.candidates?.length).map((item) => item.path)
      ?? audit.candidates.map((item) => item.worktreePath))];
    const canonical = async (target: string) => {
      const resolved = await realpath(target).catch(() => path.resolve(target));
      return process.platform === "win32" ? resolved.toLowerCase() : resolved;
    };
    const selectedProject = projectFilter ? await canonical(projectFilter) : undefined;
    const matchesProject = async (target: string) => {
      if (!selectedProject || await canonical(target) === selectedProject) return true;
      const repository = await checkoutProjectPath(target);
      return !!repository && await canonical(repository) === selectedProject;
    };
    const paths = selectedProject
      ? (await mapLimit(ownedPaths, INSPECT_CONCURRENCY, async (target) =>
        await matchesProject(target) ? target : undefined))
        .filter((target) => target !== undefined)
      : ownedPaths;
    const candidates = selectedProject
      ? (await mapLimit(audit.candidates, INSPECT_CONCURRENCY, async (item) => await matchesProject(item.worktreePath) ? item : undefined))
        .filter((item) => item !== undefined)
      : audit.candidates;
    progress.check("checkouts", paths.length);
    progress.discovery({ detail: "Measuring checkout allocation on disk", found: paths.length });
    await mapLimit(paths, INSPECT_CONCURRENCY, progress.track((target) => target, async (target, lane) => {
      measuredPaths.set(target, await this.ownedCheckoutSpace(target, ownership.get(target)?.candidates ?? [], retained, lane));
    }));
    const inspect = this.deps.inspectWorkspace ?? inspectMaintenanceWorkspace;
    const kept = { ...audit.kept };
    const excludedReasons = new Map(audit.inventory?.keptPaths?.map((item) => [item.path, item.reason]));
    progress.check("checkouts", candidates.length);
    const items = await mapLimit(candidates, INSPECT_CONCURRENCY, progress.track((candidate) => candidate.worktreePath, async (candidate, lane): Promise<ThreadMaintenanceArchivedCheckout | undefined> => {
      if (this.abort.signal.aborted) return undefined;
      try {
        const missingRepository = await missingWorktreeRepository(candidate.worktreePath);
        if (missingRepository) {
          retained.orphanIdentities.set(candidate.worktreePath, {
            directoryId: await worktreeDirectoryIdentity(candidate.worktreePath), gitDirectory: missingRepository.gitDirectory,
          });
          return { ...candidate, kind: "repositoryGone" as const, missingRepositoryPath: missingRepository.repositoryPath };
        }
        lane({ detail: "Reading Git status" });
        const inspection = await inspect(candidate.worktreePath, {
          signal: this.abort.signal, limitBytes: this.deps.snapshotLimitBytes,
          rebuildableOutputIsClean: rules.rebuildableOutputIsClean,
        });
        const keepIt = (reason: string) => {
          kept[reason] = (kept[reason] ?? 0) + 1;
          excludedReasons.set(candidate.worktreePath, reason);
          return undefined;
        };
        if (inspection.keep !== undefined) return keepIt(inspection.keep);
        // Removal snapshots through Git. A folder with no Git checkout left,
        // a primary checkout, or a folder already gone is never offered.
        const unremovable = UNREMOVABLE_CHECKOUT_REASONS[inspection.workspace.kind];
        if (unremovable !== undefined) return keepIt(unremovable);
        // An over-limit checkout is offered for a decision, never selected
        // by default: removing it snapshots every change past the limit.
        return { ...candidate, kind: "removable" as const, workspace: inspection.workspace };
      } catch (error) {
        fail("checkouts", error, { path: candidate.worktreePath, threadId: candidate.threadId });
        return undefined;
      }
    }));
    const result: ThreadMaintenanceArchivedCheckout[] = items.filter((item) => item !== undefined);
    for (const item of result) {
      const space = measuredPaths.get(item.worktreePath);
      if (space) item.space = space;
      retained.checkouts.set(item.worktreePath, item);
    }
    const offered = new Set(result.map((item) => item.worktreePath));
    const excluded = new Map<string, string[]>();
    for (const target of paths) {
      if (offered.has(target)) continue;
      const reason = excludedReasons.get(target) ?? "Protected, referenced, recent or not safe to snapshot";
      const group = excluded.get(reason);
      if (group) group.push(target);
      else excluded.set(reason, [target]);
    }
    const buildOutputs = [...retained.buildOutputs.values()].filter((item) => measuredPaths.has(item.row.checkoutPath)).map((item) => item.row);
    const owners = new MaintenanceCheckoutOwners();
    for (const row of audit.inventory?.owners ?? []) for (const thread of row.threads) owners.add(row.path, thread);
    return { items: result, kept, emptyFolders: audit.emptyFolders, ...(buildOutputs ? { buildOutputs } : {}),
      coverage: allocationCoverage(measuredPaths, audit.inventory?.providers ?? [], selectedProject ? undefined : audit.inventory?.roots,
        [...excluded].map(([reason, paths]) => ({ reason, paths, count: paths.length })), this.now(), owners) };
  }

  /** Classification is attached to an already identified checkout; its size
   * never changes the thread's idle or protection rules. */
  private async ownedCheckoutSpace(target: string, owners: ThreadArchiveCandidate[], retained: RetainedScan,
    lane: ScanLaneReport): Promise<ThreadMaintenanceSpace | undefined> {
    lane({ detail: "Measuring allocation" });
    const allocation = await this.allocation(target, retained);
    owners = owners.filter((owner) => !owner.unreadable);
    if (!owners.length || !this.deps.buildOutputs) return allocation;
    let classification = retained.outputClassification.get(target);
    if (!classification) {
      classification = (async () => {
        const classified: OwnedBuildOutput[] = [];
        const totals = new Map<"cargo", { kind: "cargo"; allocatedBytes?: number; lowerBound?: boolean }>();
        try {
          const outputs = await this.deps.buildOutputs!.scan([target], this.abort.signal, lane);
          if (outputs.kept.length) totals.set("cargo", { kind: "cargo", lowerBound: true });
          const seen = new Set<string>();
          for (const item of outputs.items) {
            if (path.resolve(item.row.checkoutPath) !== path.resolve(target) || seen.has(item.row.outputPath)) continue;
            seen.add(item.row.outputPath);
            const output: OwnedBuildOutput = { ...item, owners: [] };
            classified.push(output);
            retained.buildOutputs.set(item.row.outputPath, output);
            let total = totals.get(item.row.kind);
            if (!total) totals.set(item.row.kind, total = { kind: item.row.kind });
            if (item.row.space?.allocatedBytes !== undefined) total.allocatedBytes = (total.allocatedBytes ?? 0) + item.row.space.allocatedBytes;
            if (item.row.space?.allocatedBytes === undefined || item.row.space.lowerBound) total.lowerBound = true;
          }
        } catch (error) {
          this.deps.onError?.(error, { operation: "classify-owned-checkout-output", path: target });
        }
        return { totals: [...totals.values()], outputs: classified };
      })();
      retained.outputClassification.set(target, classification);
    }
    const { totals: rebuildableOutput, outputs } = await classification;
    // Later steps can identify more owners of a shared checkout. Reuse the
    // read-only classification without losing their identity or display data.
    for (const output of outputs) {
      output.owners = [...new Map([...output.owners, ...owners].map((owner) =>
        [buildThreadIdentityKey(owner.thread.source, owner.thread.id), owner])).values()];
      output.row.threads = output.owners.map((owner) => maintenanceKeptThread(owner, checkoutHibernationLastActivity(owner)));
    }
    return rebuildableOutput.length ? { ...allocation, rebuildableOutput } : allocation;
  }

  private async stillOwnsBuildOutput(candidate: OwnedBuildOutput): Promise<boolean> {
    const canonical = async (value: string) => {
      const target = await realpath(value).catch(() => path.resolve(value));
      return process.platform === "win32" ? target.toLowerCase() : target;
    };
    const checkout = await canonical(candidate.row.checkoutPath);
    for (const owner of candidate.owners) {
      try {
        const refreshed = await this.deps.refreshCandidate(owner);
        if (refreshed.unreadable) continue;
        if (refreshed.thread.source !== owner.thread.source || refreshed.thread.id !== owner.thread.id) continue;
        for (const cwd of candidateCheckoutDirectories(refreshed)) {
          const current = await canonical(cwd);
          if (current === checkout || current.startsWith(checkout + path.sep)) return true;
        }
      } catch { /* A thread that cannot be read is not an ownership grant. */ }
    }
    return false;
  }

  private allocation(target: string, retained: RetainedScan): Promise<ThreadMaintenanceSpace | undefined> {
    let measured = retained.allocation.get(target);
    if (!measured) {
      measured = this.deps.measureAllocation?.(target, this.abort.signal) ?? Promise.resolve(undefined);
      retained.allocation.set(target, measured);
    }
    return measured;
  }

  private async execute(request: ThreadMaintenanceApplyRequest, retained: RetainedScan): Promise<ThreadMaintenanceRun> {
    const problems: ThreadMaintenanceProblem[] = [];
    const steps: ThreadMaintenanceStepResult[] = [];
    const rows: ThreadMaintenanceRunItem[] = [];
    let finishedOrder = 0;
    const keyOf = (item: { backend: string; threadId: string }) => buildThreadIdentityKey(item.backend as AppServerBackendKind, item.threadId);
    request.archive.forEach((item, index) => {
      const entry = retained.families.get(keyOf(item));
      rows.push({ itemId: `threads:${index}`, step: "threads", action: "archive", object: entry?.row.title ?? item.threadId,
        backend: item.backend, threadId: item.threadId, path: entry?.row.worktreePath, status: "queued" });
    });
    (request.hibernate ?? []).forEach((item, index) => {
      const entry = retained.hibernate.get(keyOf(item));
      rows.push({ itemId: `hibernate:${index}`, step: "hibernate", action: "hibernate", object: entry?.row.title ?? item.threadId,
        backend: item.backend, threadId: item.threadId, path: entry?.row.worktreePath, status: "queued" });
    });
    request.removeCheckouts.forEach((item, index) => rows.push({ itemId: `remove:${index}`, step: "checkouts", action: "removeCheckout",
      object: item.worktreePath, path: item.worktreePath,
      backend: item.backend, threadId: item.threadId, status: "queued" }));
    request.trashCheckouts.forEach(({ worktreePath }, index) => rows.push({ itemId: `trash:${index}`, step: "checkouts", action: "trashCheckout",
      object: worktreePath, path: worktreePath, status: "queued" }));
    [...new Set((request.removeBuildOutputs ?? []).map((item) => item.outputPath))].forEach((outputPath, index) => rows.push({
      itemId: `output:${index}`, step: "checkouts", action: "removeBuildOutput", object: outputPath, path: outputPath, status: "queued",
    }));
    if (request.removeEmptyFolders) rows.push({ itemId: "empty", step: "checkouts", action: "removeEmptyFolders", object: "Empty worktree folders", status: "queued" });
    const byId = new Map<string, number>();
    const rowIndex = (id: string) => {
      // Archiving can insert kept worktrees next to their owner.
      if (byId.size !== rows.length) rows.forEach((row, index) => byId.set(row.itemId, index));
      return byId.get(id)!;
    };
    const update = (patch: Partial<MaintenanceRunState> = {}) => this.publish({ ...this.run!, ...patch,
      steps: steps.map((step) => ({ ...step })), problems: [...problems], items: rows });
    const change = (id: string, patch: Partial<ThreadMaintenanceRunItem>) => {
      const index = rowIndex(id);
      const previous = rows[index]!;
      const wasFinished = previous.status !== "queued" && previous.status !== "running";
      const isFinished = patch.status !== undefined && patch.status !== "queued" && patch.status !== "running";
      const row = { ...previous, ...patch,
        ...(isFinished ? wasFinished ? { finishedAt: previous.finishedAt } : { finishedOrder: ++finishedOrder } : {}) };
      rows[index] = row;
      update({ current: () => {
        const stepRows = rows.filter((item) => item.step === row.step);
        return { step: row.step, total: stepRows.length,
          processed: stepRows.filter((item) => item.status !== "queued" && item.status !== "running").length,
          object: stepRows.filter((item) => item.status === "running").map((item) => item.object).join(" · ") || undefined };
      } });
    };
    const begin = (id: string) => change(id, { status: "running", stage: "checking", startedAt: this.now() });
    const complete = (id: string, allocatedBytesRemoved?: number) => change(id, {
      status: "done", stage: undefined, finishedAt: this.now(), ...(allocatedBytesRemoved !== undefined ? { allocatedBytesRemoved } : {}),
    });
    const addProblem = (problem: ThreadMaintenanceProblem, itemId?: string) => {
      if (problems.length < FAILURE_LIMIT) problems.push(problem);
      const row = itemId !== undefined ? rows[rowIndex(itemId)]
        : rows.find((item) => item.step === problem.step && (item.status === "running" || item.status === "queued")
          && (problem.threadId ? item.threadId === problem.threadId && item.backend === problem.backend : item.path === problem.path));
      if (row) change(row.itemId, { status: problem.kind, stage: undefined, reason: problem.reason, detail: problem.detail, finishedAt: this.now() });
    };
    const stopped = () => this.run?.stopRequested === true || this.abort.signal.aborted;
    update();

    // Step 1: archive idle threads.
    const threadStep: ThreadMaintenanceStepResult = { step: "threads", ran: request.archive.length > 0, done: 0, kept: 0, failed: 0 };
    steps.push(threadStep);
    // Sub-threads first, so their parent's check below sees them archived.
    const ordered = subthreadsFirst(request.archive, (item) => retained.families.get(keyOf(item))?.family[0]);
    // A peer can gain a sub-thread of one of ours after the scan. Count
    // both reads; if this one fails, every parent with a peer sub-thread is
    // kept, since the scan's count is no longer known to be current.
    const subthreads = new Map(retained.subthreads);
    let peerUnreadable = false;
    if (request.archive.length) {
      try {
        for (const [key, list] of await this.deps.listPeerSubthreads?.() ?? []) {
          subthreads.set(key, [...new Set([...subthreads.get(key) ?? [], ...list])]);
        }
      } catch (error) {
        peerUnreadable = true;
        this.deps.onError?.(error, { step: "threads" });
      }
    }
    const archivedKeys = new Set<string>();
    for (const [index, item] of ordered.entries()) {
      const entry = retained.families.get(keyOf(item));
      const object = entry ? entry.row.title : item.threadId;
      update({ current: { step: "threads", processed: index, total: ordered.length, object } });
      const row = rows.find((row) => row.step === "threads" && row.backend === item.backend && row.threadId === item.threadId && row.status === "queued")!;
      begin(row.itemId);
      if (!entry) {
        threadStep.failed += 1;
        addProblem({ step: "threads", kind: "failed", object, reason: "Not in this scan", backend: item.backend, threadId: item.threadId });
        continue;
      }
      if (stopped()) {
        threadStep.kept += 1;
        addProblem({ step: "threads", kind: "kept", object, reason: "Stopped before archiving", backend: item.backend, threadId: item.threadId });
        continue;
      }
      const children = subthreads.get(keyOf(item)) ?? [];
      if (peerUnreadable && children.some(isPeerSubthreadKey)) {
        threadStep.kept += 1;
        addProblem({ step: "threads", kind: "kept", object, reason: PEER_SUBTHREADS_UNREADABLE,
          detail: "It has sub-threads on another instance. Scan again to retry.", backend: item.backend, threadId: item.threadId });
        continue;
      }
      const left = children.filter((child) => !archivedKeys.has(child)).length;
      if (left > MAX_SUBTHREADS_LEFT_BY_ARCHIVE) {
        threadStep.kept += 1;
        addProblem({ step: "threads", kind: "kept", object, reason: `Would leave ${left} sub-threads without their parent`,
          detail: "Archive its sub-threads too, or keep it.", backend: item.backend, threadId: item.threadId });
        continue;
      }
      try {
        const outcome = await this.archiveReviewed(entry, item.overLimit, retained.scan.rules, () => change(row.itemId, { stage: "archiving" }));
        if (typeof outcome !== "string") {
          threadStep.done += 1;
          archivedKeys.add(keyOf(item));
          complete(row.itemId);
          // The thread is archived; a worktree someone else locked stays on
          // disk. Its own row offers Unlock and Remove, as a removal row does.
          if (outcome.lockedWorktrees.length) {
            const finishedAt = this.now();
            rows.splice(rows.findIndex((candidate) => candidate.itemId === row.itemId) + 1, 0,
              ...outcome.lockedWorktrees.map((kept, lockedIndex): ThreadMaintenanceRunItem => ({
                itemId: `${row.itemId}:locked:${lockedIndex}`, step: "threads", action: "removeCheckout",
                object: kept.worktreePath, path: kept.worktreePath, backend: item.backend, threadId: item.threadId,
                status: "kept", reason: WORKTREE_LOCKED_SKIP_REASON, lockReason: kept.lockReason,
                startedAt: finishedAt, finishedAt, finishedOrder: ++finishedOrder,
              })));
            update();
          }
        } else {
          threadStep.kept += 1;
          addProblem({ step: "threads", kind: "kept", object, reason: outcome, backend: item.backend, threadId: item.threadId });
        }
      } catch (error) {
        threadStep.failed += 1;
        this.deps.onError?.(error, { step: "threads", threadId: item.threadId });
        addProblem({ step: "threads", kind: "failed", object, reason: "Archive failed", detail: errorMessage(error),
          backend: item.backend, threadId: item.threadId });
      }
    }

    // Step 2: hibernate idle checkouts. After archive, so a thread is never
    // hibernated and then archived in one run.
    const hibernateItems = request.hibernate ?? [];
    const hibernateStep: ThreadMaintenanceStepResult = { step: "hibernate", ran: hibernateItems.length > 0, done: 0, kept: 0, failed: 0 };
    steps.push(hibernateStep);
    if (hibernateItems.length) await runMaintenanceItems(hibernateItems, async (item, index) => {
      const itemId = `hibernate:${index}`;
      const entry = retained.hibernate.get(keyOf(item));
      const object = entry?.row.title ?? item.threadId;
      const ids = { backend: item.backend, threadId: item.threadId, ...(entry ? { path: entry.row.worktreePath } : {}),
        ...(entry?.row.space?.allocatedBytes !== undefined ? { bytes: entry.row.space.allocatedBytes } : {}) };
      const keepIt = (reason: string, detail?: string) => {
        hibernateStep.kept += 1;
        addProblem({ step: "hibernate", kind: "kept", object, reason, ...(detail ? { detail } : {}), ...ids }, itemId);
      };
      begin(itemId);
      if (!entry || !this.deps.hibernation) {
        hibernateStep.failed += 1;
        addProblem({ step: "hibernate", kind: "failed", object, reason: "Not in this scan", ...ids }, itemId);
        return;
      }
      if (archivedKeys.has(keyOf(item)) || (entry.row.archiveKey && archivedKeys.has(entry.row.archiveKey))) {
        keepIt("Archived in this run");
        return;
      }
      if (stopped()) {
        keepIt("Stopped before hibernating");
        return;
      }
      try {
        const refreshed = await this.deps.refreshCandidate(entry.candidate, { deferOwnership: true });
        if (checkoutHibernationLastActivity(refreshed) > entry.row.lastActivityAt) {
          keepIt("New activity during the run");
          return;
        }
        const outcome = await this.deps.hibernation.hibernate(refreshed,
          retained.hibernatePolicy ?? { ...this.deps.hibernation.getPolicy(), enabled: true },
          (stage) => change(itemId, { stage }),
          entry.coOwners);
        if (outcome === true) {
          hibernateStep.done += 1;
          if (entry.row.space?.allocatedBytes !== undefined) hibernateStep.allocatedBytesRemoved = (hibernateStep.allocatedBytesRemoved ?? 0) + entry.row.space.allocatedBytes;
          complete(itemId, entry.row.space?.allocatedBytes);
        }
        else keepIt(outcome === false ? "Hibernation cancelled" : outcome);
      } catch (error) {
        hibernateStep.failed += 1;
        this.deps.onError?.(error, { step: "hibernate", threadId: item.threadId });
        addProblem({ step: "hibernate", kind: "failed", object, reason: "Hibernation failed", detail: errorMessage(error), ...ids }, itemId);
      }
    });

    // Step 3: archived checkouts. One failure never skips the rest.
    const checkoutStep: ThreadMaintenanceStepResult = { step: "checkouts",
      ran: request.removeCheckouts.length > 0 || request.trashCheckouts.length > 0
        || (request.removeUnreferenced?.length ?? 0) > 0 || (request.removeBuildOutputs?.length ?? 0) > 0 || request.removeEmptyFolders,
      done: 0, kept: 0, failed: 0 };
    steps.push(checkoutStep);
    const removedPaths = new Set<string>();
    const removed = (worktreePath: string) => {
      if (removedPaths.has(worktreePath)) return;
      removedPaths.add(worktreePath);
      const bytes = retained.checkouts.get(worktreePath)?.space?.allocatedBytes;
      if (bytes !== undefined) checkoutStep.allocatedBytesRemoved = (checkoutStep.allocatedBytesRemoved ?? 0) + bytes;
      const row = rows.find((item) => item.step === "checkouts" && item.path === worktreePath
        && item.action === "removeCheckout");
      if (row) complete(row.itemId, bytes);
    };
    // An over-limit checkout is removed only with the reviewed approval,
    // capped 10% above the size the review showed, as an over-limit archive is.
    const snapshotLimits: { worktreePath: string; bytes: number }[] = [];
    const removable = request.removeCheckouts.filter((item) => {
      const checkout = retained.checkouts.get(item.worktreePath);
      if (checkout?.kind !== "removable") return false;
      if (checkout.workspace?.kind !== "overLimit") return true;
      if (!item.snapshotAll) return false;
      snapshotLimits.push({ worktreePath: item.worktreePath, bytes: reviewedSnapshotCap(checkout.workspace.bytes) });
      return true;
    });
    for (const item of request.removeCheckouts) {
      const checkout = retained.checkouts.get(item.worktreePath);
      if (checkout?.kind !== "removable") {
        checkoutStep.failed += 1;
        addProblem({ step: "checkouts", kind: "failed", object: item.worktreePath, reason: "Not in this scan", path: item.worktreePath });
      } else if (checkout.workspace?.kind === "overLimit" && !item.snapshotAll) {
        checkoutStep.kept += 1;
        addProblem({ step: "checkouts", kind: "kept", object: item.worktreePath, reason: "Changes are over the snapshot limit", path: item.worktreePath });
      }
    }
    const keepStopped = (worktreePath: string, itemId?: string) => {
      checkoutStep.kept += 1;
      addProblem({ step: "checkouts", kind: "kept", object: worktreePath, reason: "Stopped before removing", path: worktreePath }, itemId);
    };
    if ((removable.length || request.removeEmptyFolders) && stopped()) {
      for (const item of removable) keepStopped(item.worktreePath);
    } else if (removable.length || request.removeEmptyFolders) {
      if (request.removeEmptyFolders) begin("empty");
      // Removal re-checks every archived checkout's ownership before it
      // reports any one of them. The selected ones are in progress, not waiting.
      for (const item of removable) {
        const row = rows.find((row) => row.action === "removeCheckout" && row.path === item.worktreePath);
        if (row?.status === "queued") begin(row.itemId);
      }
      update({ current: { step: "checkouts", processed: 0, total: removable.length, object: removable[0]?.worktreePath } });
      try {
        const removal = await this.deps.removeArchivedCheckouts({
          worktreePaths: removable.map((item) => item.worktreePath), emptyFolders: request.removeEmptyFolders,
          ...(snapshotLimits.length ? { snapshotLimits } : {}),
        }, { stopped, onItem: (item) => {
          const row = rows.find((row) => row.action === "removeCheckout" && row.path === item.path);
          if (!row) return;
          const terminal = item.status !== "running" && item.status !== "queued";
          change(row.itemId, { ...item, ...(row.startedAt === undefined ? { startedAt: this.now() } : {}),
            ...(terminal ? { finishedAt: this.now(), stage: undefined } : {}) });
        } });
        checkoutStep.done += removal.removed.length + removal.emptyFoldersRemoved;
        if (request.removeEmptyFolders) {
          if (removal.emptyFoldersFailed.length) change("empty", { status: "failed", reason: "Folder removal failed", finishedAt: this.now() });
          else if (stopped()) change("empty", { status: "kept", stage: undefined, reason: "Stopped before removing", finishedAt: this.now() });
          else complete("empty");
        }
        for (const item of removal.removed) removed(item.worktreePath);
        for (const item of removal.kept) {
          checkoutStep.kept += 1;
          addProblem({ step: "checkouts", kind: "kept", object: item.worktreePath, reason: item.reason, path: item.worktreePath });
          const row = item.lock && rows.find((row) => row.action === "removeCheckout" && row.path === item.worktreePath);
          if (row && item.lock) change(row.itemId, { lockReason: item.lock.lockReason });
        }
        for (const item of [...removal.failed, ...removal.emptyFoldersFailed]) {
          checkoutStep.failed += 1;
          addProblem({ step: "checkouts", kind: "failed", object: item.worktreePath, reason: "Removal failed",
            detail: item.message, path: item.worktreePath });
        }
      } catch (error) {
        checkoutStep.failed += removable.length;
        this.deps.onError?.(error, { step: "checkouts" });
        addProblem({ step: "checkouts", kind: "failed", object: `${removable.length} checkouts`, reason: "Removal failed",
          detail: errorMessage(error) });
        for (const row of rows.filter((item) => item.action === "removeCheckout" || item.action === "removeEmptyFolders")) {
          if (row.status === "queued" || row.status === "running") change(row.itemId, { status: "failed", reason: "Removal failed", detail: errorMessage(error), finishedAt: this.now() });
        }
      }
    }
    const selectedTrashPaths = new Set<string>();
    if (request.trashCheckouts.length) await runMaintenanceItems(request.trashCheckouts, async ({ worktreePath }, index) => {
      const reviewed = retained.orphanIdentities.get(worktreePath);
      const id = `trash:${index}`;
      const duplicate = selectedTrashPaths.has(worktreePath);
      selectedTrashPaths.add(worktreePath);
      begin(id);
      if (stopped()) {
        keepStopped(worktreePath, id);
        return;
      }
      if (duplicate) {
        checkoutStep.kept += 1;
        addProblem({ step: "checkouts", kind: "kept", object: worktreePath, reason: "Duplicate selection", path: worktreePath }, id);
        return;
      }
      try {
        // Approval covers this directory and the registration its gitfile named.
        if (!reviewed || retained.checkouts.get(worktreePath)?.kind !== "repositoryGone" || !this.deps.isManagedCheckoutPath(worktreePath)
          || (await missingWorktreeRepository(worktreePath))?.gitDirectory !== reviewed.gitDirectory
          || await worktreeDirectoryIdentity(worktreePath) !== reviewed.directoryId) {
          checkoutStep.kept += 1;
          addProblem({ step: "checkouts", kind: "kept", object: worktreePath, reason: "No longer safe to move",
            detail: "The checkout or its repository changed, or it is outside a managed worktree folder.", path: worktreePath }, id);
          return;
        }
        change(id, { stage: "removing" });
        await this.deps.trashItem(worktreePath);
        checkoutStep.done += 1;
        removedPaths.add(worktreePath);
        complete(id);
      } catch (error) {
        checkoutStep.failed += 1;
        this.deps.onError?.(error, { step: "checkouts", path: worktreePath });
        addProblem({ step: "checkouts", kind: "failed", object: worktreePath, reason: "Move to Trash failed",
          detail: errorMessage(error), path: worktreePath }, id);
      }
    });
    for (const { worktreePath } of request.removeUnreferenced ?? []) {
      checkoutStep.kept += 1;
      addProblem({ step: "checkouts", kind: "kept", object: worktreePath, path: worktreePath,
        reason: "No identified thread owns this checkout" });
    }
    const outputPaths = [...new Set((request.removeBuildOutputs ?? []).map((item) => item.outputPath))];
    if (outputPaths.length) await runMaintenanceItems(outputPaths, async (outputPath, index) => {
      begin(`output:${index}`);
      const candidate = retained.buildOutputs.get(outputPath);
      if (!candidate || !this.deps.buildOutputs) {
        checkoutStep.failed += 1;
        addProblem({ step: "checkouts", kind: "failed", object: outputPath, path: outputPath, reason: "Not in this scan" });
        return;
      }
      if ([...removedPaths].some((parent) => outputPath.startsWith(parent + path.sep))) {
        change(`output:${index}`, { status: "kept", reason: "Removed with its checkout", finishedAt: this.now() });
        return;
      }
      if (stopped()) { keepStopped(outputPath); return; }
      try {
        if (!await this.stillOwnsBuildOutput(candidate)) {
          checkoutStep.kept += 1;
          addProblem({ step: "checkouts", kind: "kept", object: outputPath, path: outputPath,
            reason: "Thread no longer identifies this checkout" });
          return;
        }
        change(`output:${index}`, { stage: "removing" });
        const result = await this.deps.buildOutputs.remove(candidate, this.abort.signal);
        if (result.kept) {
          checkoutStep.kept += 1;
          addProblem({ step: "checkouts", kind: "kept", object: outputPath, path: outputPath, reason: result.kept,
            ...(candidate.row.space?.allocatedBytes !== undefined ? { bytes: candidate.row.space.allocatedBytes } : {}) });
        } else if (!result.alreadyGone) {
          checkoutStep.done += 1;
          if (result.allocatedBytesRemoved !== undefined) checkoutStep.allocatedBytesRemoved = (checkoutStep.allocatedBytesRemoved ?? 0) + result.allocatedBytesRemoved;
          complete(`output:${index}`, result.allocatedBytesRemoved);
        } else {
          change(`output:${index}`, { status: "kept", reason: "Already removed", finishedAt: this.now() });
        }
      } catch (error) {
        checkoutStep.failed += 1;
        addProblem({ step: "checkouts", kind: "failed", object: outputPath, path: outputPath, reason: "Build output removal failed", detail: errorMessage(error) });
      }
    });
    // Repository-gone checkouts the operator left unselected are kept on
    // purpose. A run that skipped this step reports nothing about them.
    for (const checkout of checkoutStep.ran ? retained.checkouts.values() : []) {
      if (problems.length >= FAILURE_LIMIT) break;
      if (checkout.kind === "repositoryGone" && !selectedTrashPaths.has(checkout.worktreePath)) {
        problems.push({ step: "checkouts", kind: "kept", object: checkout.worktreePath, reason: "Repository no longer exists",
          detail: checkout.missingRepositoryPath, path: checkout.worktreePath });
      }
    }

    // Step 4: expired archives are deleted by the hourly sweep under the
    // Settings retention period; the reviewed run reports, never deletes.
    steps.push({ step: "expired", ran: false, done: 0, kept: 0, failed: 0 });
    for (const row of rows) {
      if (row.status === "queued" || row.status === "running") {
        const duplicate = rows.some((other) => other !== row && other.step === row.step && row.path !== undefined && other.path === row.path
          && (other.status === "done" || other.status === "kept"));
        const status = stopped() || duplicate ? "kept" : "failed";
        const reason = stopped() ? "Stopped before removing" : duplicate ? "Duplicate selection" : "No removal result reported";
        rows[rowIndex(row.itemId)] = { ...row, status, stage: undefined, reason, finishedAt: this.now(), finishedOrder: ++finishedOrder };
        const step = steps.find((step) => step.step === row.step)!;
        step[status] += 1;
        addProblem({ step: row.step, kind: status, object: row.object, path: row.path, backend: row.backend, threadId: row.threadId, reason });
      }
    }
    update();
    const finished = { ...this.run!, running: false, finishedAt: this.now(), current: undefined,
      steps: [...steps], problems: [...problems] };
    this.publish(finished);
    return this.getRun()!;
  }

  /** When archived, the worktrees it kept locked; else the reason the thread
   * was kept. Throws on failure. */
  private async archiveReviewed(
    entry: ReviewedFamily,
    overLimit: ThreadMaintenanceApplyRequest["archive"][number]["overLimit"],
    rules: ThreadMaintenanceRules,
    onArchive: () => void,
  ): Promise<{ lockedWorktrees: WorktreeLockedKept[] } | string> {
    const refreshed = await Promise.all(entry.family.map((item) => this.deps.refreshCandidate(item)));
    if (archiveCandidateLastActivity(refreshed[0]!) > entry.row.lastActivityAt) return "New activity during the run";
    const policy = { ...this.deps.getPolicy(), mode: "age" as const, inactivityDays: 0 };
    const reason = familyKeepReason(refreshed, this.now(), policy, this.deps.isBusy);
    if (reason) return reason;
    if (refreshed.some((candidate, index) => archiveWorkspaceChanged(entry.family[index]!, candidate))) {
      return "Workspace changed since the scan";
    }
    const resolveProject = this.deps.resolveProject ?? createMaintenanceProjectResolver(this.abort.signal);
    if (await resolveProject(refreshed[0]!) !== entry.project) return "Repository changed since the scan";
    const inspection = await this.inspectFamily(refreshed, rules, { reviewed: entry });
    if (inspection.keep !== undefined) return inspection.keep;
    const workspace = inspection.workspace;
    let snapshotLimit: { worktreePath: string; bytes: number } | undefined;
    if (workspace.kind === "overLimit") {
      if (!overLimit) return "Changes are over the snapshot limit";
      if (entry.row.workspace.kind !== "overLimit" || !entry.row.worktreePath) return "Changes grew after the review";
      const bytes = reviewedSnapshotCap(entry.row.workspace.bytes);
      if (workspace.bytes > bytes) return "Changes grew after the review";
      if (overLimit === "snapshotAll") snapshotLimit = { worktreePath: entry.row.worktreePath, bytes };
    }
    onArchive();
    const archived = await this.deps.archiveFamily(refreshed, {
      preserveWorktrees: workspace.kind === "overLimit" && overLimit === "keepCheckout",
      ...(snapshotLimit ? { snapshotLimit } : {}),
    });
    if (archived === false) return "Archive cancelled";
    return { lockedWorktrees: archived === true ? [] : archived.lockedWorktrees };
  }

  private publish(snapshot: MaintenanceRunState): void {
    const immediate = !snapshot.running || snapshot.runId !== this.run?.runId || snapshot.stopRequested !== this.run?.stopRequested;
    const run = { ...snapshot, revision: ++this.revision };
    this.run = run;
    this.observedRun = undefined;
    const notify = () => {
      if (this.runNoticeTimer) clearTimeout(this.runNoticeTimer);
      this.runNoticeTimer = undefined;
      this.lastRunNoticeAt = Date.now();
      this.deps.onRun?.(this.getRun()!);
    };
    if (immediate || Date.now() - this.lastRunNoticeAt >= 250) notify();
    else if (!this.runNoticeTimer) {
      this.runNoticeTimer = setTimeout(notify, Math.max(0, 250 - (Date.now() - this.lastRunNoticeAt)));
      this.runNoticeTimer.unref?.();
    }
  }

  private now(): number {
    return this.deps.now?.() ?? Date.now();
  }

  private newId(): string {
    return this.deps.newId?.() ?? `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
  }
}

function familyKeepReason(
  family: ThreadArchiveCandidate[],
  now: number,
  policy: DesktopThreadArchivePolicy,
  isBusy: (candidate: ThreadArchiveCandidate) => boolean,
): string | undefined {
  for (const item of family) {
    const reason = archiveCandidateKeepReason(item, now, policy);
    if (reason) return reason;
  }
  return family.some(isBusy) ? "Busy" : undefined;
}

/** Archive checkpoints a worktree left by a fresh-start handoff too, even
 * when the checkout the thread currently uses is hibernated. */
function archiveDirectories({ thread, overlay }: ThreadArchiveCandidate) {
  return withRetainedWorktrees([...thread.linkedDirectories, ...overlay?.extraLinkedDirectories ?? []], overlay);
}

function archiveWorkspaceChanged(reviewed: ThreadArchiveCandidate, fresh: ThreadArchiveCandidate): boolean {
  const cwd = ({ thread, overlay }: ThreadArchiveCandidate) => {
    const value = resolveThreadWorkspaceCwd(thread, overlay?.extraLinkedDirectories);
    return value && path.normalize(value);
  };
  if (cwd(reviewed) !== cwd(fresh)) return true;
  const paths = new Set(archiveDirectories(reviewed).map((directory) => path.normalize(directory.worktreePath ?? directory.path)));
  return archiveDirectories(fresh).some((directory) => !paths.has(path.normalize(directory.worktreePath ?? directory.path)));
}

function workspaceRank(workspace: ThreadMaintenanceWorkspace): number {
  switch (workspace.kind) {
    case "overLimit": return 4;
    case "changes": return 3;
    case "clean": return 2;
    case "notGit":
    case "inPlace": return 1;
    case "missing": return 0;
  }
}

function normalizeRules(rules: ThreadMaintenanceRules): ThreadMaintenanceRules {
  return {
    mode: rules.mode === "age" ? "age" : "count",
    keepPerProject: clampInteger(rules.keepPerProject, 0, 10_000),
    inactivityDays: clampInteger(rules.inactivityDays, 0, 3650),
    rebuildableOutputIsClean: true,
  };
}

function clampInteger(value: number, min: number, max: number): number {
  return Number.isFinite(value) ? Math.min(max, Math.max(min, Math.round(value))) : min;
}

/** The primary checkout a linked worktree belongs to, read from its `.git`
 * pointer (`<checkout>/.git/worktrees/<name>`). It works when the repository is
 * gone too. Undefined when the folder is not a linked worktree. */
async function checkoutProjectPath(worktreePath: string): Promise<string | undefined> {
  let pointer: string;
  try {
    pointer = await readFile(path.join(worktreePath, ".git"), "utf8");
  } catch {
    return undefined;
  }
  const match = /^gitdir:\s*(.+)$/m.exec(pointer);
  if (!match) return undefined;
  const gitDirectory = path.resolve(worktreePath, match[1]!.trim());
  if (path.basename(path.dirname(gitDirectory)) !== "worktrees") return undefined;
  const commonDirectory = path.dirname(path.dirname(gitDirectory));
  return path.basename(commonDirectory) === ".git" ? path.dirname(commonDirectory) : commonDirectory;
}

/** A scan's position, without the window's progress id. */
export type ScanProgressSnapshot = Omit<ThreadMaintenanceScanProgress, "progressId">;

function providerCounts(backends: string[]): NonNullable<ThreadMaintenanceCoverage["providers"]> {
  const counts = new Map<string, number>();
  for (const backend of backends) counts.set(backend, (counts.get(backend) ?? 0) + 1);
  return [...counts].map(([backend, threads]) => ({ backend, threads }));
}

/** Counts each checkout once, independently of how many threads share it.
 * Unknown allocation stays unknown; partial sums are explicitly lower bounds. */
function allocationCoverage(
  paths: ReadonlyMap<string, ThreadMaintenanceSpace | undefined>,
  providers: NonNullable<ThreadMaintenanceCoverage["providers"]>,
  scannedRoots: string[] = [],
  exclusions: { reason: string; count: number; paths: string[] }[] = [],
  measuredAt: number,
  owners?: MaintenanceCheckoutOwners,
): ThreadMaintenanceCoverage {
  const roots = new Map<string, ThreadMaintenanceCoverage["roots"][number]>();
  const rootFor = (target: string) => {
    const explicit = scannedRoots.filter((root) => target === root || target.startsWith(root + path.sep))
      .sort((a, b) => b.length - a.length)[0];
    if (explicit) return explicit;
    const marker = path.sep + "worktrees" + path.sep;
    const index = target.lastIndexOf(marker);
    return index >= 0 ? target.slice(0, index + marker.length - 1) : path.dirname(target);
  };
  const rootRow = (root: string) => {
    let row = roots.get(root);
    if (!row) {
      const normalized = root.replace(/\\/g, "/");
      const owner = /\/\.codex(?:\/|$)/.test(normalized) ? "codex"
        : /\/\.pwrag(?:ent|nt)(?:\/|$)/.test(normalized) ? "pwragent" : "other";
      row = { path: root, owner, checkouts: 0 };
      roots.set(root, row);
    }
    return row;
  };
  for (const root of scannedRoots) rootRow(root);
  for (const [target, space] of paths) {
    const row = rootRow(rootFor(target));
    row.checkouts += 1;
    if (space?.allocatedBytes !== undefined) row.allocatedBytes = (row.allocatedBytes ?? 0) + space.allocatedBytes;
    if (space?.allocatedBytes === undefined || space.lowerBound) row.lowerBound = true;
  }
  const largestKept = new Map<string, ThreadMaintenanceKeptCheckout>();
  for (const item of exclusions) for (const target of item.paths) {
    if (largestKept.has(target)) continue;
    const threads = owners?.forPath(target);
    largestKept.set(target, { path: target, reason: item.reason,
      ...(threads?.length ? { threads } : {}),
      ...(paths.get(target)?.rebuildableOutput ? { rebuildableOutput: paths.get(target)!.rebuildableOutput } : {}),
      ...(paths.get(target)?.allocatedBytes !== undefined ? { allocatedBytes: paths.get(target)!.allocatedBytes } : {}) });
  }
  const keptCheckouts = [...largestKept.values()].sort((a, b) => (b.allocatedBytes ?? -1) - (a.allocatedBytes ?? -1));
  return { roots: [...roots.values()], providers, measuredAt,
    largestKept: keptCheckouts.slice(0, 10), keptCheckouts,
    excluded: exclusions.filter((item) => item.count > 0).map((item) => {
      const measured = item.paths.map((target) => paths.get(target)?.allocatedBytes);
      return { reason: item.reason, count: item.count,
        ...(measured.some((value) => value !== undefined)
          ? { allocatedBytes: measured.reduce<number>((sum, value) => sum + (value ?? 0), 0) } : {}) };
    }) };
}

/** What one item in flight is doing now; it reaches only that item's lane. */
type ScanLaneReport = (update: MaintenanceDiscoveryProgress) => void;

/** Tracks where a scan is and tells the listener on every change. A step
 * starts "listing" while it reads what to check, then counts items as they
 * finish. Items in flight are named, in the order they started, and each
 * holds the lowest free lane until it ends, so its row never moves. */
class ScanProgress {
  private step: ThreadMaintenanceScanStep;
  private stage: ScanProgressSnapshot["stage"] = "listing";
  private processed = 0;
  private total = 0;
  private readonly inFlight: string[] = [];
  private readonly lanes: (ThreadMaintenanceScanLane | undefined)[] = [];
  private discoveryState: MaintenanceDiscoveryProgress = {};

  constructor(private readonly steps: ThreadMaintenanceScanStep[], private readonly listener?: (progress: ScanProgressSnapshot) => void,
    private readonly laneCount = INSPECT_CONCURRENCY, private readonly now: () => number = Date.now) {
    this.step = steps[0] ?? "threads";
  }

  list(step: ThreadMaintenanceScanStep): void {
    this.reset(step, "listing", 0);
  }

  check(step: ThreadMaintenanceScanStep, total: number): void {
    this.reset(step, "checking", total);
  }

  discovery(update: MaintenanceDiscoveryProgress): void {
    this.discoveryState = update;
    this.emit();
  }

  /** Wraps one item's work so it is named in its own lane while it runs and
   * counted when it ends. What the work reports through its lane stays on
   * that lane; it never replaces the step's own words. */
  track<T, R>(label: (item: T) => string, work: (item: T, lane: ScanLaneReport) => Promise<R>): (item: T) => Promise<R> {
    return async (item) => {
      const name = label(item);
      this.inFlight.push(name);
      let slot = this.lanes.findIndex((lane) => lane === undefined);
      if (slot < 0) slot = this.lanes.length;
      const lane: ThreadMaintenanceScanLane = { slot, name, startedAt: this.now() };
      this.lanes[slot] = lane;
      let open = true;
      this.emit();
      try {
        return await work(item, (update) => {
          // A late report from work that already ended, or from before a
          // step reset, has no lane to land on.
          if (!open || this.lanes[slot] !== lane) return;
          delete lane.detail;
          delete lane.root;
          if (update.detail) lane.detail = update.detail;
          if (update.root) lane.root = update.root;
          this.emit();
        });
      } finally {
        open = false;
        const index = this.inFlight.indexOf(name);
        if (index >= 0) this.inFlight.splice(index, 1);
        if (this.lanes[slot] === lane) this.lanes[slot] = undefined;
        while (this.lanes.length && this.lanes.at(-1) === undefined) this.lanes.pop();
        this.processed += 1;
        this.emit();
      }
    };
  }

  private reset(step: ThreadMaintenanceScanStep, stage: ScanProgressSnapshot["stage"], total: number): void {
    this.step = step;
    this.stage = stage;
    this.processed = 0;
    this.total = total;
    this.inFlight.length = 0;
    this.lanes.length = 0;
    this.discoveryState = {};
    this.emit();
  }

  private emit(): void {
    this.listener?.({
      steps: [...this.steps], step: this.step, stage: this.stage,
      processed: this.processed, total: this.total, inFlight: [...this.inFlight],
      laneCount: this.laneCount,
      lanes: this.lanes.filter((lane) => lane !== undefined).map((lane) => ({ ...lane })),
      ...this.discoveryState,
    });
  }
}

async function mapLimit<T, R>(items: T[], limit: number, work: (item: T) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const index = next++;
      results[index] = await work(items[index]!);
    }
  });
  await Promise.all(workers);
  return results;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
