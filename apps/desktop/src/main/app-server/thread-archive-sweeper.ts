import type {
  AppServerBackendKind,
  AppServerThreadSummary,
} from "@pwragent/shared/contracts/normalized-app-server";
import type { ThreadOverlayState } from "@pwragent/shared/contracts/navigation";
import {
  DEFAULT_THREAD_ARCHIVE_POLICY,
  DEVELOPMENT_HIBERNATION_SKIP_REASON,
  THREAD_ARCHIVE_SWEEP_FAILURE_LIMIT,
  type DesktopThreadArchivePolicy,
  type DesktopThreadArchiveSweepFailure,
  type DesktopThreadArchiveSweepStatus,
} from "@pwragent/shared/thread-archive-policy";
import { type DesktopCheckoutHibernationPolicy } from "@pwragent/shared/checkout-hibernation-policy";
import { buildThreadIdentityKey } from "@pwragent/shared/contracts/navigation";
import { isCodexChatsDirectory } from "@pwragent/shared/directory-navigation";
import { toolWorktreeRootOwner } from "@pwragent/shared/worktree-paths";
import { type ThreadPullRequestWatchSummary } from "@pwragent/shared/contracts/thread-tools";
import { withCodexRequestActivity } from "../codex-app-server/request-activity";
import { CheckoutPathOwners, eventLoopPacer } from "./checkout-path-owners";
import path from "node:path";

export const THREAD_ARCHIVE_SWEEP_INTERVAL_MS = 60 * 60_000;
export const THREAD_ARCHIVE_SWEEP_START_DELAY_MS = 60_000;

export type ThreadArchiveCandidate = {
  thread: AppServerThreadSummary;
  overlay?: ThreadOverlayState;
  /** This read verified the attached linked checkout inside a canonical
   * PwrAgent root or against its explicit operator registration receipt.
   * Recomputed on the final ownership recheck. */
  managedWorktreePath?: string;
  /** A sub-agent card on the thread is still pending, running or blocked. */
  activeSubAgent?: boolean;
  /** A PR watch (watching or dispatching) will wake the thread. */
  activePrWatch?: boolean;
  /** The already-read watches, so maintenance can identify the protecting PR. */
  activePrWatches?: ThreadPullRequestWatchSummary[];
  /** A Continue After wait holds this thread's merge. */
  mergeHeld?: boolean;
  /** Its overlay or sub-agent state could not be read; fail closed. */
  unreadable?: boolean;
  /** A PwrAgent monitor worker whose every card has ended. It ran in its
   * parent's checkout and no longer uses it, so it shares no checkout. */
  finishedMonitorWorker?: boolean;
};

/** Card statuses that keep housekeeping away from a thread. */
export const ARCHIVE_ACTIVE_SUB_AGENT_STATUSES: readonly string[] = ["running", "pending", "cancelling", "blocked"];

/** The hourly sweep never archives a thread: archiving is the operator's
 * call (a thread, a selection, or Thread maintenance). It cleans up after
 * archives the operator made and hibernates idle checkouts. */
type SweeperDeps = {
  /** Resolves to the number of expired families deleted. A cleanup that
   * logs its own per-thread failures reports each through onFailure. */
  cleanupRetention?: (onFailure: (error: unknown, details?: SweepFailureDetails) => void) => Promise<number | void>;
  cleanupWorktrees?: (options: {
    manual: boolean;
    onProgress: (status: NonNullable<DesktopThreadArchiveSweepStatus["worktrees"]>) => void;
    onFailure: (error: unknown, details?: SweepFailureDetails) => void;
  }) => Promise<void>;
  listCandidates: (signal: AbortSignal) => Promise<ThreadArchiveCandidate[]>;
  /** Locks thread worktrees another app's cleanup could remove. Runs first,
   * and lists threads only when it finds one without a lock. */
  protectWorktrees?: (listCandidates: () => Promise<ThreadArchiveCandidate[]>, signal: AbortSignal) => Promise<void>;
  onError: (error: unknown, threadId?: string) => void;
  onStatus?: (status: DesktopThreadArchiveSweepStatus) => void;
  /** Idle checkout hibernation, the sweep's last phase. Absent: no phase. */
  hibernation?: CheckoutHibernationSweepDeps;
};

export type CheckoutHibernationSweepDeps = {
  disableAutomatic?: boolean;
  getPolicy: () => DesktopCheckoutHibernationPolicy;
  /** Why this candidate's checkout stays, from thread state alone, or
   * undefined. Undefined target: the thread has no checkout to hibernate,
   * and is not counted. */
  keepReason: (candidate: ThreadArchiveCandidate, candidates: readonly ThreadArchiveCandidate[],
    policy: DesktopCheckoutHibernationPolicy, now: number, owners: CheckoutPathOwners<ThreadArchiveCandidate>) => {
      target?: string; keep?: string;
    };
  /** Why the checkout itself must stay, from Git, or undefined. */
  inspectWorkspace: (worktreePath: string, policy: DesktopCheckoutHibernationPolicy, signal: AbortSignal) => Promise<string | undefined>;
  /** True when hibernated, false when cancelled, or the reason it was kept. */
  hibernate: (candidate: ThreadArchiveCandidate, policy: DesktopCheckoutHibernationPolicy,
    coOwners?: readonly ThreadArchiveCandidate[]) => Promise<boolean | string>;
};

type SweepTally = Pick<DesktopThreadArchiveSweepStatus, "deleted" | "failed" | "error" | "failures" | "hibernation">;
type SweepFailureDetails = { path?: string; threadId?: string };
type SweepPhase = DesktopThreadArchiveSweepFailure["phase"];

/** Keep reasons Thread Maintenance and hibernation report for a checkout that must stay. */
export const WORKSPACE_KEEP_REASONS = {
  changes: "Uncommitted changes",
  unretained: "Commits on no branch",
} as const;

export function isOutsideAnyGitRepository(error: unknown): boolean {
  const stderr = (error as { stderr?: unknown })?.stderr;
  const text = `${error instanceof Error ? error.message : String(error)}\n${typeof stderr === "string" ? stderr : ""}`;
  return text.includes("not a git repository (or any of the parent directories)");
}

export function archiveCandidateLastActivity({ thread, overlay }: ThreadArchiveCandidate): number {
  return Math.max(thread.updatedAt ?? 0, overlay?.lastSeenAt ?? 0, overlay?.archiveRestoredAt ?? 0,
    ...(overlay?.worktreeSnapshots ?? []).map((snapshot) => snapshot.restoredAt ?? 0));
}

export const CLAUDE_CHECKOUT_KEEP_REASON = "Checkout ownership not registered";

/** A worktree under PwrAgent's own root (`~/.pwragent/…/worktrees/<id>/<name>`). */
export function isPwrAgentWorktreePath(value: string | undefined): boolean {
  return toolWorktreeRootOwner(value) === "pwragent";
}

/** The Claude thread works in a PwrAgent worktree, and no directory it uses
 * is marked as someone else's checkout. */
export function isPwrAgentClaudeCheckout({ thread, overlay, managedWorktreePath }: Pick<ThreadArchiveCandidate, "thread" | "overlay" | "managedWorktreePath">): boolean {
  const directories = [...thread.linkedDirectories, ...overlay?.extraLinkedDirectories ?? []];
  return isPwrAgentWorktreePath(thread.projectKey)
    && directories.every((directory) => (directory.worktreeOwnership !== "external"
      || (managedWorktreePath && directory.worktreePath && path.resolve(directory.worktreePath) === path.resolve(managedWorktreePath)))
      && (!directory.worktreePath || isPwrAgentWorktreePath(directory.worktreePath)));
}

/** `allowPinned` is for checkout hibernation, which keeps the thread listed. */
export function archiveCandidateProtectionReason(
  { thread, overlay, managedWorktreePath, activeSubAgent, activePrWatch, mergeHeld, unreadable }: ThreadArchiveCandidate,
  options: { allowPinned?: boolean; allowOwnedClaudeWorktree?: boolean; ignoreClaudeCheckoutOwnership?: boolean } = {},
): string | undefined {
  if (unreadable) return "Thread state unreadable";
  if (!options.allowPinned && (thread.isPinned || overlay?.pinnedRank !== undefined)) return "Pinned thread";
  if (overlay?.agent) return "Agent thread";
  if (mergeHeld) return "Merge held";
  if (overlay?.queuedAgentChange || overlay?.prAutoDispatchPending) return "Pending work";
  // The agent asked to be woken by its PR; archiving would strand the wake.
  if (activePrWatch) return "Watching a PR";
  if (overlay?.scheduledStart?.state === "scheduled") return "Scheduled work";
  if ((overlay?.codexEnvironmentRuntime ?? thread.codexEnvironmentRuntime)?.executionTarget === "remote") return "Remote execution";
  // Claude threads are cleaned up only in a worktree PwrAgent created. A
  // Claude session can also run in a checkout the operator or Claude Code made.
  if (!options.ignoreClaudeCheckoutOwnership
    && thread.source === "claude" && !isPwrAgentClaudeCheckout({ thread, overlay, managedWorktreePath })
    && !(options.allowOwnedClaudeWorktree
      && thread.linkedDirectories.some((directory) => directory.kind === "worktree" && directory.worktreePath)
      && [...thread.linkedDirectories, ...overlay?.extraLinkedDirectories ?? []].every((directory) => directory.worktreeOwnership !== "external"
        || (managedWorktreePath && directory.worktreePath && path.resolve(directory.worktreePath) === path.resolve(managedWorktreePath))))) {
    return CLAUDE_CHECKOUT_KEEP_REASON;
  }
  // The Codex app owns its chat folders' threads; housekeeping leaves them alone.
  if ([...thread.linkedDirectories, ...overlay?.extraLinkedDirectories ?? []].some(isCodexChatsDirectory)) return "Codex chat folder";
  if (activeSubAgent) return "Active subagent";
  if (thread.threadStatus !== "idle" && thread.threadStatus !== "notLoaded") {
    return thread.threadStatus === undefined ? "Provider status unavailable" : "Active or blocked chat";
  }
  return undefined;
}

export function isProtectedArchiveCandidate(candidate: ThreadArchiveCandidate): boolean {
  return archiveCandidateProtectionReason(candidate) !== undefined;
}

/** Why the policy keeps a candidate, or undefined when it is stale. */
export function archiveCandidateKeepReason(
  candidate: ThreadArchiveCandidate,
  now: number,
  policy: DesktopThreadArchivePolicy = { ...DEFAULT_THREAD_ARCHIVE_POLICY, mode: "age" },
): string | undefined {
  const { thread, overlay } = candidate;
  if (thread.archivedAt !== undefined || overlay?.archiveTombstonedAt !== undefined) return "Already archived";
  const protection = archiveCandidateProtectionReason(candidate);
  if (protection) return protection;
  if (!Number.isFinite(thread.updatedAt) || (thread.updatedAt ?? 0) <= 0) return "Activity unknown";
  return policy.mode === "count" || now - archiveCandidateLastActivity(candidate) >= policy.inactivityDays * 86_400_000
    ? undefined
    : "Recently active";
}

/** A parent archived with more sub-threads left than this would scatter
 * them: archive ungroups or promotes them. Archiving the children is fine. */
export const MAX_SUBTHREADS_LEFT_BY_ARCHIVE = 2;

export const SUBTHREAD_PARENT_KEEP_REASON = "Parent of 3+ sub-threads";

export const PEER_SUBTHREADS_UNREADABLE = "Sub-threads on other instances could not be read";

const PEER_SUBTHREAD_KEY_PREFIX = "peer/";

/** The key a peer's sub-thread is counted under. It never equals a local
 * identity key, so an archive here never counts it as archived. */
export function peerSubthreadKey(instanceId: string, backend: AppServerBackendKind, threadId: string): string {
  return `${PEER_SUBTHREAD_KEY_PREFIX}${instanceId}/${buildThreadIdentityKey(backend, threadId)}`;
}

export function isPeerSubthreadKey(key: string): boolean {
  return key.startsWith(PEER_SUBTHREAD_KEY_PREFIX);
}

/** Direct, non-archived sub-threads per parent identity key. A local
 * sub-thread's parent link lives on its own overlay. `peerChildren` adds this
 * machine's threads' sub-threads on peers (`peerSubthreadChildren`): archive
 * ungroups those too. Peer parents and native sub-agents (which archive with
 * their root) are not counted. */
export function subthreadChildren(
  candidates: readonly ThreadArchiveCandidate[],
  peerChildren?: ReadonlyMap<string, readonly string[]>,
): Map<string, string[]> {
  const children = new Map<string, string[]>();
  for (const [key, list] of peerChildren ?? []) children.set(key, [...list]);
  for (const { thread, overlay } of candidates) {
    const parentId = overlay?.parentThreadId?.trim();
    if (!parentId || overlay?.parentThreadInstanceId || thread.codexNativeSubAgent) continue;
    if (overlay?.archiveTombstonedAt !== undefined || overlay?.archiveRetentionStartedAt !== undefined) continue;
    const key = buildThreadIdentityKey(overlay?.parentThreadBackend ?? thread.source, parentId);
    children.set(key, [...children.get(key) ?? [], buildThreadIdentityKey(thread.source, thread.id)]);
  }
  return children;
}

/** Removes from `selected` every parent that would leave more than
 * MAX_SUBTHREADS_LEFT_BY_ARCHIVE sub-threads behind, counting selected
 * children as gone. Repeats until stable, since keeping a child that is itself
 * a parent can push its own parent over the limit. Returns the kept keys. */
export function keepSubthreadParents(selected: Set<string>, children: ReadonlyMap<string, readonly string[]>): string[] {
  const kept: string[] = [];
  for (let changed = true; changed;) {
    changed = false;
    for (const key of [...selected]) {
      const left = (children.get(key) ?? []).filter((child) => !selected.has(child)).length;
      if (left > MAX_SUBTHREADS_LEFT_BY_ARCHIVE) {
        selected.delete(key);
        kept.push(key);
        changed = true;
      }
    }
  }
  return kept;
}

/** Deepest sub-threads first, then their parents, then top-level threads;
 * otherwise in the given order. A sub-thread that is itself a parent must wait
 * for its own sub-threads, or its archive promotes them. */
export function subthreadsFirst<T>(
  items: readonly T[],
  candidateOf: (item: T) => Pick<ThreadArchiveCandidate, "thread" | "overlay"> | undefined =
    (item) => item as unknown as ThreadArchiveCandidate,
): T[] {
  const parentOf = new Map<string, string | undefined>();
  for (const item of items) {
    const candidate = candidateOf(item);
    if (!candidate) continue;
    const parentId = candidate.overlay?.parentThreadId?.trim();
    parentOf.set(buildThreadIdentityKey(candidate.thread.source, candidate.thread.id), parentId
      ? buildThreadIdentityKey(candidate.overlay?.parentThreadBackend ?? candidate.thread.source, parentId)
      : undefined);
  }
  // Parent links walked from the item, bounded so a parent loop cannot spin.
  const depth = (item: T): number => {
    const candidate = candidateOf(item);
    if (!candidate) return 0;
    let key = buildThreadIdentityKey(candidate.thread.source, candidate.thread.id);
    let levels = 0;
    while (levels <= items.length) {
      const parent = parentOf.get(key);
      if (!parent) break;
      levels += 1;
      key = parent;
    }
    return levels;
  };
  const depths = new Map(items.map((item) => [item, depth(item)]));
  return [...items].sort((a, b) => depths.get(b)! - depths.get(a)!);
}

/** Groups each root with its native sub-agent threads, which archive with it. */
export function archiveFamilies(candidates: ThreadArchiveCandidate[]): (root: ThreadArchiveCandidate) => ThreadArchiveCandidate[] {
  const children = new Map<string, ThreadArchiveCandidate[]>();
  for (const candidate of candidates) {
    const parentId = candidate.thread.codexNativeSubAgent?.parentThreadId;
    if (!parentId) continue;
    const key = buildThreadIdentityKey(candidate.thread.source, parentId);
    children.set(key, [...children.get(key) ?? [], candidate]);
  }
  return (root) => {
    const group: ThreadArchiveCandidate[] = [];
    const seen = new Set<string>();
    const visit = (candidate: ThreadArchiveCandidate) => {
      const key = buildThreadIdentityKey(candidate.thread.source, candidate.thread.id);
      if (seen.has(key)) return;
      seen.add(key);
      group.push(candidate);
      for (const child of children.get(key) ?? []) visit(child);
    };
    visit(root);
    return group;
  };
}

/** Main-process housekeeping. Only explicit start() schedules it, so registry
 * construction and startup discovery never wait on archive or Git work. */
export class ThreadArchiveSweeper {
  private timer?: ReturnType<typeof setTimeout>;
  private started = false;
  private running?: { manual: boolean; promise: Promise<void> };
  private queuedManual?: Promise<void>;
  private readonly abort = new AbortController();
  private status: DesktopThreadArchiveSweepStatus = { running: false, deleted: 0, failed: 0 };

  constructor(private readonly deps: SweeperDeps) {}

  getStatus(): DesktopThreadArchiveSweepStatus {
    return this.status;
  }

  start(): void {
    if (this.started || this.abort.signal.aborted) return;
    this.started = true;
    this.schedule(THREAD_ARCHIVE_SWEEP_START_DELAY_MS);
  }

  /** Join the active sweep, except when a manual request needs a follow-up
   * because the active sweep skips automatic hibernation in development. */
  sweep(options: { manual?: boolean } = {}): Promise<void> {
    if (this.abort.signal.aborted) return Promise.resolve();
    const manual = options.manual === true;
    if (this.running) {
      if (manual && !this.running.manual && this.deps.hibernation?.disableAutomatic) {
        return this.queuedManual ??= this.running.promise.then(() => {
          this.queuedManual = undefined;
          return this.sweep({ manual: true });
        });
      }
      return this.running.promise;
    }
    clearTimeout(this.timer);
    const tally: SweepTally = { deleted: 0, failed: 0 };
    this.publish({ ...tally, running: true, startedAt: Date.now() });
    const promise = withCodexRequestActivity(
      { countsAsActivity: false }, () => this.run(tally, manual),
    ).catch((error) => {
      if (!this.abort.signal.aborted) this.fail(tally, "sweep", error);
    }).finally(() => {
      this.running = undefined;
      if (this.abort.signal.aborted) return;
      this.publish({ ...this.status, ...tally, running: false, finishedAt: Date.now() });
      if (this.started) this.schedule(THREAD_ARCHIVE_SWEEP_INTERVAL_MS);
    });
    this.running = { manual, promise };
    return promise;
  }

  async stop(): Promise<void> {
    clearTimeout(this.timer);
    this.abort.abort();
    // A deletion or hibernation already sent must settle before the registry
    // closes its stores.
    await this.running?.promise;
  }

  private schedule(delay: number): void {
    this.timer = setTimeout(() => { void this.sweep(); }, delay);
    this.timer.unref?.();
    this.publish({ ...this.status, nextAt: Date.now() + delay });
  }

  private publish(status: DesktopThreadArchiveSweepStatus): void {
    this.status = status;
    this.deps.onStatus?.(status);
  }

  private count(tally: SweepTally, phase: SweepPhase, error: unknown, details: SweepFailureDetails = {}): void {
    const message = error instanceof Error ? error.message : String(error);
    tally.failed += 1;
    tally.error ??= message;
    const failures = tally.failures ??= [];
    if (failures.length < THREAD_ARCHIVE_SWEEP_FAILURE_LIMIT) {
      failures.push({ phase, message,
        ...(details.path ? { path: details.path } : {}),
        ...(details.threadId ? { threadId: details.threadId } : {}) });
    }
  }

  private fail(tally: SweepTally, phase: SweepPhase, error: unknown, threadId?: string): void {
    this.count(tally, phase, error, { threadId });
    this.deps.onError(error, threadId);
  }

  private async run(tally: SweepTally, manual: boolean): Promise<void> {
    // Each phase reports its own failures; none of them stops a later phase.
    // Hibernation reuses this pass's list, and each removal checks a fresh one.
    let listed: Promise<ThreadArchiveCandidate[]> | undefined;
    try {
      if (this.deps.protectWorktrees) await this.deps.protectWorktrees(() => listed ??= this.deps.listCandidates(this.abort.signal), this.abort.signal);
    } catch (error) {
      listed = undefined;
      if (!this.abort.signal.aborted) this.fail(tally, "worktrees", error);
    }
    if (this.abort.signal.aborted) return;
    try {
      await this.deps.cleanupWorktrees?.({ manual,
        onProgress: (worktrees) => this.publish({ ...this.status, ...tally, worktrees }),
        onFailure: (error, details) => this.count(tally, "worktrees", error, details),
      });
    } catch (error) { if (!this.abort.signal.aborted) this.fail(tally, "worktrees", error); }
    try { tally.deleted += await this.deps.cleanupRetention?.((error, details) => this.count(tally, "retention", error, details)) || 0; }
    catch (error) { if (!this.abort.signal.aborted) this.fail(tally, "retention", error); }
    if (this.abort.signal.aborted) return;
    await this.hibernateCheckouts(tally, manual, listed);
  }

  private async hibernateCheckouts(tally: SweepTally, manual: boolean, listed?: Promise<ThreadArchiveCandidate[]>): Promise<void> {
    const deps = this.deps.hibernation;
    if (!deps) return;
    if (deps.disableAutomatic && !manual) {
      tally.hibernation = { checked: 0, hibernated: 0, kept: {}, skipped: DEVELOPMENT_HIBERNATION_SKIP_REASON };
      return;
    }
    let policy: DesktopCheckoutHibernationPolicy;
    try { policy = deps.getPolicy(); }
    catch (error) {
      this.fail(tally, "hibernation", error);
      tally.hibernation = { checked: 0, hibernated: 0, kept: {}, skipped: "The hibernation policy could not be read" };
      return;
    }
    const hibernation: NonNullable<SweepTally["hibernation"]> = { checked: 0, hibernated: 0, kept: {} };
    tally.hibernation = hibernation;
    if (!policy.enabled) {
      hibernation.skipped = "Hibernation is off";
      return;
    }
    // Inspecting a checkout reads Git and measures its files, so a long pass
    // reports as it goes; the row would otherwise read only "Running".
    const progress = () => this.publish({
      ...this.status, ...tally, hibernation: { ...hibernation, kept: { ...hibernation.kept } },
    });
    progress();
    const keep = (reason: string) => { hibernation.kept[reason] = (hibernation.kept[reason] ?? 0) + 1; };
    let candidates: ThreadArchiveCandidate[];
    try { candidates = await (listed ?? this.deps.listCandidates(this.abort.signal)); }
    catch (error) {
      if (!this.abort.signal.aborted) this.fail(tally, "hibernation", error);
      hibernation.skipped = "Threads could not be listed";
      return;
    }
    // One owner index for this pass's list. The removal re-checks sharing
    // against a fresh list of its own.
    const owners = new CheckoutPathOwners<ThreadArchiveCandidate>(candidates);
    // Settled co-owners of one checkout hibernate together on the first owner
    // evaluated. Evaluate non-native threads before native sub-agents so a
    // settled parent hibernates its inherited checkout first; also reconcile
    // any earlier kept tallies on the same path if a later co-owner hibernates
    // it, so one checkout is never counted as both kept and hibernated.
    const hibernatedPaths = new Set<string>();
    const keptByPath = new Map<string, string[]>();
    const recordKept = (canonicalPath: string, reason: string) => {
      keep(reason);
      const list = keptByPath.get(canonicalPath);
      if (list) list.push(reason);
      else keptByPath.set(canonicalPath, [reason]);
    };
    const rollbackKeptForPath = (canonicalPath: string) => {
      const prior = keptByPath.get(canonicalPath);
      if (!prior?.length) return;
      keptByPath.delete(canonicalPath);
      hibernation.checked = Math.max(0, hibernation.checked - prior.length);
      for (const reason of prior) {
        const next = (hibernation.kept[reason] ?? 0) - 1;
        if (next <= 0) delete hibernation.kept[reason];
        else hibernation.kept[reason] = next;
      }
    };
    const orderedCandidates = [
      ...candidates.filter((candidate) => !candidate.thread.codexNativeSubAgent),
      ...candidates.filter((candidate) => Boolean(candidate.thread.codexNativeSubAgent)),
    ];
    // Most candidates are kept on thread state alone, with nothing awaited.
    const pace = eventLoopPacer();
    // Keep one pass timestamp across synchronous evaluations so shared-group
    // eligibility stays O(k) per checkout; refresh and invalidate caches after
    // any event-loop yield or async work so live busy state is never stale.
    let passNow = Date.now();
    for (const candidate of orderedCandidates) {
      if (this.abort.signal.aborted) return;
      if (await pace()) {
        passNow = Date.now();
        owners.invalidateDerivedCaches();
      }
      if (this.abort.signal.aborted) return;
      // Native children may own an independent checkout. Shared-path rules
      // protect inherited checkouts, regardless of where the parent lives.
      let inspected = false;
      try {
        const listed = deps.keepReason(candidate, candidates, policy, passNow, owners);
        if (!listed.target) continue;
        const canonicalTarget = path.resolve(listed.target);
        if (hibernatedPaths.has(canonicalTarget)) continue;
        hibernation.checked += 1;
        if (listed.keep) {
          recordKept(canonicalTarget, listed.keep);
          continue;
        }
        inspected = true;
        const workspace = await deps.inspectWorkspace(listed.target, policy, this.abort.signal);
        passNow = Date.now();
        owners.invalidateDerivedCaches();
        if (this.abort.signal.aborted) return;
        if (workspace) {
          recordKept(canonicalTarget, workspace);
          continue;
        }
        if (JSON.stringify(deps.getPolicy()) !== JSON.stringify(policy)) return;
        const coOwners = owners.coOwners(candidate, listed.target);
        const result = await deps.hibernate(candidate, policy, coOwners.length ? coOwners : undefined);
        passNow = Date.now();
        owners.invalidateDerivedCaches();
        if (result === true) {
          rollbackKeptForPath(canonicalTarget);
          hibernatedPaths.add(canonicalTarget);
          hibernation.hibernated += 1;
        } else recordKept(canonicalTarget, result === false ? "Hibernation cancelled" : result);
      } catch (error) {
        if (!this.abort.signal.aborted) {
          this.count(tally, "hibernation", error, { threadId: candidate.thread.id });
          this.deps.onError(error, candidate.thread.id);
        }
      } finally {
        if (inspected && !this.abort.signal.aborted) progress();
      }
    }
  }
}
