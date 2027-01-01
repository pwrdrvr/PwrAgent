import { buildPullRequestStatusKey, type PrSummary } from "@pwragent/shared/contracts/navigation";
import { FORGE_PRODUCTS } from "@pwragent/shared/forge-product";
import { getMainLogger } from "../log";
import { parseForgePrRefFromUrl as parsePrRefFromUrl, type ForgePrRef as PrRef } from "./forge-pr-ref";
import {
  GITHUB_RECONNECT_DEDUP_MS,
  type GithubHostCooldown,
} from "./github-graphql-client";
import { isTerminalPullRequest } from "./pr-derivations";
import type { GitLabPollRequest } from "./gitlab-pr-fetcher";

const schedulerLog = getMainLogger("pwragent:pr-poller");

/**
 * Background PR-status poller.
 *
 * Before this existed, the ONLY recurring PR refresh was a renderer interval
 * scoped to the selected thread, so every other open project's chips were a
 * snapshot from whenever the operator last moused over them. This walks every
 * tracked, non-terminal PR on an attention-weighted cadence instead.
 *
 * The scheduler is deliberately dependency-injected and holds no reference to
 * AppServerService — that keeps it unit-testable without booting the app, and
 * keeps the module graph acyclic.
 *
 * GitHub batches across repositories. GitLab batches per target project and
 * takes its first token at transport admission. Additional pages and
 * verification reads spend their own tokens.
 */

/**
 * `icebox` is not a cadence — it means "stop watching this PR entirely."
 * Everything else polls on the cadence below.
 */
export type PrPollTier = "focused" | "warm" | "cold" | "icebox";

/** The tiers that actually poll. `icebox` is excluded by construction. */
export type PollablePrTier = Exclude<PrPollTier, "icebox">;

export type PrPollTarget = {
  prKey: string;
  pr: PrSummary;
  /** Thread keys (`backend:threadId`) that show this PR. Drives tier + publish. */
  threadKeys: string[];
  /** Transcript interest shares existing tiers without creating a thread attachment. */
  subscriptionTier?: "focused" | "cold";
  /** A persisted watch authorizes the observation without a visible attachment. */
  durableWatch?: true;
  /** Reuse a status fetched by another consumer, including across remounts. */
  fetchedAt?: number;
};

/** Target cadence per pollable tier, when the window is visible. */
export const TIER_CADENCE_MS: Record<PollablePrTier, number> = {
  focused: 60_000,
  warm: 150_000,
  cold: 300_000,
};

/**
 * A PR that has not actually changed in this long gets demoted to the slowest
 * tier. Active PRs (CI running, review churn) keep the budget; a PR that has
 * sat untouched for six hours is unlikely to need minute-level freshness.
 */
export const QUIET_DEMOTION_MS = 6 * 60 * 60_000;

/**
 * The icebox threshold. A PR whose status has not changed AND whose threads
 * have not been touched in this long falls off the monitor list completely —
 * we stop spending any budget on it.
 *
 * This is intentionally self-latching: an iceboxed PR is never polled, so its
 * `lastChangedAt` can never advance on its own, so it stays iceboxed until the
 * operator interacts with one of its threads. That is the point — a branch
 * abandoned two weeks ago should cost nothing, forever, until you look at it.
 * Touching the thread (selecting it, or a turn completing in it) puts it back
 * on the list immediately at the focused/warm tier.
 */
export const ICEBOX_AFTER_MS = 24 * 60 * 60_000;

/** When the window is hidden, stretch every cadence rather than stopping dead. */
const HIDDEN_WINDOW_CADENCE_MULTIPLIER = 4;

const TICK_INTERVAL_MS = 15_000;
/**
 * Cap initial batches per tick. This spreads a large backlog across ticks.
 */
const MAX_BATCHES_PER_TICK = 3;

const TIER_RANK: Record<PollablePrTier, number> = {
  focused: 0,
  warm: 1,
  cold: 2,
};

export type PrPollingSchedulerDeps = {
  /** Every tracked PR, with the threads that reference it. */
  listTargets: () => PrPollTarget[] | Promise<PrPollTarget[]>;
  /** Threads the operator is looking at right now (selected + on-screen). */
  getFocusedThreadKeys: () => ReadonlySet<string>;
  isWindowVisible: () => boolean;
  /** Global scheduled-fetch ceiling. One token per REQUEST, not per PR. */
  tryTakeToken: (targets?: PrPollTarget[]) => boolean;
  fetchPullRequests: (refs: PrRef[], gitlabPoll?: GitLabPollRequest) => Promise<PrSummary[]>;
  onPollUnavailable?: (targets: PrPollTarget[], failed: boolean) => void;
  /** One token-bounded probe allowed through the client's outage cooldown. */
  fetchPullRequestsAfterReconnect?: PrPollingSchedulerDeps["fetchPullRequests"];
  /**
   * The forge client's current cooldown for this PR's host, or undefined when
   * it would send a request now. A held-back PR stays due.
   */
  getCooldown?: (target: PrPollTarget) => GithubHostCooldown | undefined;
  /** Persist + publish. Returns the prKeys whose status actually changed. */
  applyResults: (prs: PrSummary[], fetchedAt: number, fetchedAtByKey?: ReadonlyMap<string, number>,
    watchKeys?: ReadonlySet<string>) => Promise<string[]>;
  /** Targets read, refused by the forge, or already fresh/terminal; deferred and unanswered work stays pending. */
  onTargetsHandled?: (prKeys: string[]) => void;
  /** Allocate a globally ordered token immediately before starting a request. */
  getObservationTimestamp?: () => number;
  now?: () => number;
};

type PollState = {
  lastPolledAt: number;
  retryAt?: number;
  /** Last time this PR's status actually changed — drives quiet-demotion. */
  lastChangedAt: number;
  /**
   * Last time the operator touched one of this PR's threads (focused it, or a
   * turn completed in it). Together with `lastChangedAt` this decides whether
   * the PR is still worth watching at all.
   */
  lastInteractionAt: number;
};

/** Is the operator looking at a thread that shows this PR right now? */
export function isTargetFocused(
  target: PrPollTarget,
  focusedThreadKeys: ReadonlySet<string>,
): boolean {
  return target.threadKeys.some((threadKey) => focusedThreadKeys.has(threadKey));
}

/**
 * Pick the tier for one target. Exported for tests.
 *
 * Focus wins outright: if the operator is looking at a thread showing this PR,
 * it polls fast no matter how long it had been quiet — which is what makes the
 * icebox safe to be aggressive about.
 */
export function assignTier(params: {
  target: PrPollTarget;
  focusedThreadKeys: ReadonlySet<string>;
  lastChangedAt: number;
  lastInteractionAt: number;
  now: number;
}): PrPollTier {
  if (
    isTargetFocused(params.target, params.focusedThreadKeys)
    || params.target.subscriptionTier === "focused"
  ) {
    return "focused";
  }
  if (params.target.subscriptionTier && params.target.threadKeys.length === 0) {
    return params.target.subscriptionTier;
  }
  // Either real movement on the PR or the operator touching its thread counts
  // as "still live" — neither alone should be able to freeze an active PR out.
  const lastActivityAt = Math.max(params.lastChangedAt, params.lastInteractionAt);
  const quietForMs = params.now - lastActivityAt;
  if (quietForMs > ICEBOX_AFTER_MS) {
    return params.target.subscriptionTier ?? (params.target.durableWatch ? "cold" : "icebox");
  }
  return quietForMs <= QUIET_DEMOTION_MS ? "warm" : "cold";
}

export class PrPollingScheduler {
  private readonly deps: PrPollingSchedulerDeps;
  private readonly now: () => number;
  private readonly pollState = new Map<string, PollState>();
  /**
   * Threads touched since the last pass, from signals the scheduler cannot see
   * itself (a turn completing in a background thread). Drained each tick.
   */
  private readonly pendingInteractionThreadKeys = new Set<string>();
  /**
   * PRs a caller needs read now, whatever their tier or cadence: Continue
   * After confirming several green PRs together. A key stays until its PR is
   * read, or a full pass no longer lists it; the token budget and retry
   * cooldowns still apply.
   */
  private readonly refreshNowKeys = new Set<string>();
  private timer: NodeJS.Timeout | undefined;
  private ticking = false;
  private tickPending = false;
  private readonly pendingTargetLists = new Set<() => PrPollTarget[]>();
  private reconnectProbePending = false;
  private reconnectProbeWaitingForBudget = false;
  private lastReconnectProbeAt = Number.NEGATIVE_INFINITY;

  constructor(deps: PrPollingSchedulerDeps) {
    this.deps = deps;
    this.now = deps.now ?? (() => Date.now());
  }

  start(): void {
    if (this.timer) {
      return;
    }
    this.timer = setInterval(() => {
      void this.tick();
    }, TICK_INTERVAL_MS);
    // Never hold the process open just to poll PR chips.
    this.timer.unref?.();
    schedulerLog.debug("PR polling scheduler started", {
      tickIntervalMs: TICK_INTERVAL_MS,
    });
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
    this.pollState.clear();
    this.tickPending = false;
    this.pendingTargetLists.clear();
    this.pendingInteractionThreadKeys.clear();
    this.refreshNowKeys.clear();
    this.reconnectProbePending = false;
    this.reconnectProbeWaitingForBudget = false;
    this.lastReconnectProbeAt = Number.NEGATIVE_INFINITY;
  }

  /** Drop ephemeral clocks even when the background timer is disabled. */
  forgetTarget(prKey: string): void {
    this.pollState.delete(prKey);
  }

  /**
   * Record that the operator (or an agent turn) touched these threads. Thaws
   * any iceboxed PRs on them at the next tick.
   *
   * Focus is already sampled every tick, so this is for interactions the
   * scheduler cannot observe — chiefly a turn completing in a thread that is
   * not on screen.
   */
  noteThreadInteraction(threadKeys: string[]): void {
    for (const threadKey of threadKeys) {
      this.pendingInteractionThreadKeys.add(threadKey);
    }
  }

  /**
   * Read these PRs on the next pass, ahead of other due PRs and regardless of
   * cadence or icebox, so they come back together. One request per caller
   * need: the caller rate-limits itself.
   */
  async refreshNow(prKeys: readonly string[]): Promise<void> {
    if (prKeys.length === 0) return;
    for (const prKey of prKeys) this.refreshNowKeys.add(prKey);
    await this.tick();
  }

  /**
   * Chromium observed an offline → online transition. Force one batch through
   * the normal token budget so a successful GitHub response can end slow mode
   * early. Multiple windows can emit the same event, so dedupe globally here.
   */
  async probeAfterNetworkReconnect(): Promise<void> {
    const now = this.now();
    if (now - this.lastReconnectProbeAt < GITHUB_RECONNECT_DEDUP_MS) {
      return;
    }
    this.lastReconnectProbeAt = now;
    if (this.ticking) {
      this.reconnectProbePending = true;
      return;
    }
    await this.runReconnectProbeExclusive();
  }

  /** One scheduling pass. Exposed so tests can drive it without timers. */
  async tick(targets?: () => PrPollTarget[]): Promise<void> {
    // Ticks must not overlap: a slow sweep would otherwise stack requests and
    // re-select the same not-yet-marked targets.
    if (this.ticking) {
      if (targets) this.pendingTargetLists.add(targets);
      else this.tickPending = true;
      return;
    }
    this.ticking = true;
    try {
      if (this.reconnectProbeWaitingForBudget) {
        await this.runReconnectProbe();
      } else {
        await this.runTick(targets?.());
      }
    } catch (error) {
      schedulerLog.warn("PR poll tick failed", {
        error: error instanceof Error ? error.message : String(error),
      });
    } finally {
      this.finishTick();
    }
  }

  private async runReconnectProbeExclusive(): Promise<void> {
    this.ticking = true;
    try {
      await this.runReconnectProbe();
    } catch (error) {
      schedulerLog.warn("PR reconnect probe failed", {
        error: error instanceof Error ? error.message : String(error),
      });
    } finally {
      this.finishTick();
    }
  }

  private finishTick(): void {
    this.ticking = false;
    if (this.reconnectProbePending) {
      this.reconnectProbePending = false;
      void this.runReconnectProbeExclusive();
      return;
    }
    if (this.tickPending) {
      this.tickPending = false;
      void this.tick();
      return;
    }
    if (this.pendingTargetLists.size) {
      const pending = [...this.pendingTargetLists];
      this.pendingTargetLists.clear();
      void this.tick(() => pending.flatMap((getTargets) => getTargets()));
    }
  }

  private async runTick(requestedTargets?: PrPollTarget[]): Promise<void> {
    const now = this.now();
    const listed = requestedTargets ?? this.deps.listTargets();
    const targets = Array.isArray(listed) ? listed : await listed;
    // Incremental chip requests must neither scan the full registry nor prune
    // the polling clocks of unrelated PRs.
    if (!requestedTargets) this.prunePollState(targets);

    const due = this.selectDueTargets(targets, now, false, !requestedTargets);
    if (due.length === 0) {
      this.deps.onTargetsHandled?.(targets.map((target) => target.prKey));
      return;
    }

    const dueKeys = new Set(due.map((target) => target.prKey));
    this.deps.onTargetsHandled?.(targets
      .filter((target) => !dueKeys.has(target.prKey))
      .map((target) => target.prKey));

    // The client would skip these without sending anything. Polling them
    // anyway would restart their cadence and delay the first read after an
    // outage by minutes.
    const ready = this.excludeCooldowns(due, now).filter((target) => !this.deps.getCooldown?.(target));
    const githubReads: Promise<void>[] = [];
    const run = (batch: PrPollTarget[]) => this.pollBatch(batch).catch((error: unknown) => {
      schedulerLog.warn("PR poll batch failed", { error: error instanceof Error ? error.message : String(error) });
    });
    for (const batch of buildPrPollBatches(ready).slice(0, MAX_BATCHES_PER_TICK)) {
      if (isGitLabPollBatch(batch)) {
        // GitLab only charges on dispatch. Give a due batch its opportunity
        // to finish its paid follow-ups before starting a later batch.
        await run(batch);
        continue;
      }
      if (!this.deps.tryTakeToken(batch)) continue;
      githubReads.push(run(batch));
    }
    await Promise.all(githubReads);
  }

  private async runReconnectProbe(): Promise<void> {
    this.reconnectProbeWaitingForBudget = false;
    const now = this.now();
    const listed = this.deps.listTargets();
    const targets = Array.isArray(listed) ? listed : await listed;
    this.prunePollState(targets);
    const batch = buildPrPollBatches(this.excludeCooldowns(this.selectDueTargets(targets, now, true), now))[0] ?? [];
    if (batch.length === 0) {
      return;
    }
    if (!isGitLabPollBatch(batch) && !this.deps.tryTakeToken(batch)) {
      this.reconnectProbeWaitingForBudget = true;
      schedulerLog.debug("PR reconnect probe deferred: token bucket empty");
      return;
    }
    await this.pollBatch(
      batch,
      this.deps.fetchPullRequestsAfterReconnect ?? this.deps.fetchPullRequests,
      true,
    );
  }

  private excludeCooldowns(targets: PrPollTarget[], now: number): PrPollTarget[] {
    return targets.filter((target) => (this.pollState.get(target.prKey)?.retryAt ?? 0) <= now);
  }

  private selectDueTargets(
    targets: PrPollTarget[],
    now: number,
    ignoreCadence = false,
    drainInteractions = true,
  ): PrPollTarget[] {
    const focusedThreadKeys = this.deps.getFocusedThreadKeys();
    const cadenceMultiplier = this.deps.isWindowVisible()
      ? 1
      : HIDDEN_WINDOW_CADENCE_MULTIPLIER;

    const due: { target: PrPollTarget; tier: PollablePrTier; lastPolledAt: number; forced: boolean }[] = [];
    const listed = new Set<string>();
    for (const target of targets) {
      // Transcript links keep closed PRs eligible: a closed PR can reopen.
      // Merged PRs need no recurring work.
      if (isTerminalPullRequest(target.pr) && (
        !target.subscriptionTier
        || target.pr.lifecycleState === "merged"
        || target.pr.state === "merged"
      )) {
        continue;
      }
      const state = this.ensurePollState(target.prKey, now);

      // Refresh the interaction clock BEFORE assigning a tier, so touching a
      // thread thaws its iceboxed PRs on this very tick. Focus is sampled
      // continuously (not just on change) so a thread sat on for a day does
      // not age into the icebox while the operator is staring at it.
      if (
        isTargetFocused(target, focusedThreadKeys)
        || target.threadKeys.some((threadKey) =>
          this.pendingInteractionThreadKeys.has(threadKey),
        )
      ) {
        state.lastInteractionAt = now;
      }

      const tier = assignTier({
        target,
        focusedThreadKeys,
        lastChangedAt: state.lastChangedAt,
        lastInteractionAt: state.lastInteractionAt,
        now,
      });
      listed.add(target.prKey);
      const forced = drainInteractions && this.refreshNowKeys.has(target.prKey);
      if (tier === "icebox" && !forced) {
        // Off the monitor list entirely — no cadence, no budget, no request.
        continue;
      }
      const cadence = tier === "icebox" ? 0 : TIER_CADENCE_MS[tier] * cadenceMultiplier;
      const lastPolledAt = Math.max(state.lastPolledAt, target.fetchedAt ?? 0);
      if (!ignoreCadence && !forced && now - lastPolledAt < cadence) {
        continue;
      }
      due.push({ target, tier: tier === "icebox" ? "cold" : tier, lastPolledAt: state.lastPolledAt, forced });
    }
    // Drained once per pass: every target has now had a chance to see them.
    if (drainInteractions) {
      this.pendingInteractionThreadKeys.clear();
      // A requested PR no full pass lists, or one that is now terminal, has
      // nothing left to read. The rest wait for a token or a cooldown.
      for (const prKey of this.refreshNowKeys) {
        if (!listed.has(prKey)) this.refreshNowKeys.delete(prKey);
      }
    }

    // Requested reads first, then focused, then least-recently-polled. The
    // last key is what makes the sweep round-robin instead of starving the
    // tail of a long list.
    due.sort((a, b) =>
      Number(b.forced) - Number(a.forced)
      || TIER_RANK[a.tier] - TIER_RANK[b.tier] || a.lastPolledAt - b.lastPolledAt,
    );
    return due.map((entry) => entry.target);
  }

  private async pollBatch(
    batch: PrPollTarget[],
    fetchPullRequests = this.deps.fetchPullRequests,
    reconnect = false,
  ): Promise<void> {
    const refs: PrRef[] = [];
    for (const target of batch) {
      const ref = parsePrRefFromUrl(target.pr.url);
      if (!ref) {
        schedulerLog.debug("skipping PR with unparseable url", {
          prKey: target.prKey,
        });
        continue;
      }
      refs.push(ref);
    }

    const attemptedAt = this.now();
    const observedAt = this.deps.getObservationTimestamp?.() ?? attemptedAt;
    const deferred = new Map<number, number | undefined>();
    const fetchedAtByKey = new Map<string, number>();
    const beforeAttempt = new Map(batch.map((target) => [target.prKey, {
      lastPolledAt: this.pollState.get(target.prKey)?.lastPolledAt ?? 0,
      refreshNow: this.refreshNowKeys.has(target.prKey),
    }]));
    const gitlabPoll: GitLabPollRequest | undefined = refs[0]?.kind === "gitlab" ? {
      takeFirstRequestToken: () => {
        const taken = this.deps.tryTakeToken(batch);
        if (!taken && reconnect) this.reconnectProbeWaitingForBudget = true;
        return taken;
      },
      defer: (iid, retryAt) => deferred.set(iid, retryAt),
      recordObservation: (pr, fetchedAt) => fetchedAtByKey.set(buildPullRequestStatusKey(pr), fetchedAt),
    } : undefined;
    const markAttempted = () => {
      // Leave deferred MRs pending, even if a transcript is the only owner.
      const handled: string[] = [];
      for (const target of batch) {
        const state = this.ensurePollState(target.prKey, attemptedAt);
        state.retryAt = deferred.get(target.pr.number);
        if (deferred.has(target.pr.number)) continue;
        state.lastPolledAt = attemptedAt;
        this.refreshNowKeys.delete(target.prKey);
        handled.push(target.prKey);
      }
      if (gitlabPoll && handled.length > 0) this.deps.onTargetsHandled?.(handled);
    };
    if (!gitlabPoll) markAttempted();

    if (refs.length === 0) {
      this.deps.onTargetsHandled?.(batch.map((target) => target.prKey));
      return;
    }

    let prs: PrSummary[];
    try {
      prs = gitlabPoll ? await fetchPullRequests(refs, gitlabPoll) : await fetchPullRequests(refs);
    } catch (error) {
      this.deps.onPollUnavailable?.(batch, true);
      if (!gitlabPoll) this.deps.onTargetsHandled?.(batch.map((target) => target.prKey));
      throw error;
    } finally {
      if (gitlabPoll) markAttempted();
    }
    const returnedKeys = new Set(prs.map((pr) => buildPullRequestStatusKey(pr)));
    const missing = batch.filter((target) => !deferred.has(target.pr.number) && !returnedKeys.has(target.prKey));
    if (missing.length > 0) this.deps.onPollUnavailable?.(missing, false);
    // A dropped connection read nothing, so these PRs are due again as soon as
    // the cooldown ends, not a full cadence later. An error GitHub sent keeps
    // the cadence: a PR that always fails would otherwise be polled nonstop and
    // hold the whole host in cooldown.
    const unanswered = new Set<string>();
    for (const target of missing) {
      if (!this.deps.getCooldown?.(target)?.unanswered) continue;
      unanswered.add(target.prKey);
      const state = this.pollState.get(target.prKey);
      const before = beforeAttempt.get(target.prKey);
      if (!state || !before) continue;
      state.lastPolledAt = before.lastPolledAt;
      if (before.refreshNow) this.refreshNowKeys.add(target.prKey);
    }
    if (!gitlabPoll) {
      this.deps.onTargetsHandled?.(batch
        .filter((target) => !unanswered.has(target.prKey))
        .map((target) => target.prKey));
    }
    if (prs.length === 0) {
      return;
    }

    // Order competing observations by when their request started, not when the
    // network happened to finish. Otherwise an older slow response can clobber
    // a newer hover/selection result simply by completing last.
    const watchKeys = new Set(batch.filter((target) => target.durableWatch).map((target) => target.prKey));
    const changedKeys = watchKeys.size
      ? await this.deps.applyResults(prs, observedAt, fetchedAtByKey.size ? fetchedAtByKey : undefined, watchKeys)
      : fetchedAtByKey.size
      ? await this.deps.applyResults(prs, observedAt, fetchedAtByKey)
      : await this.deps.applyResults(prs, observedAt);
    for (const prKey of changedKeys) {
      const state = this.pollState.get(prKey);
      if (state) {
        state.lastChangedAt = Math.max(state.lastChangedAt, fetchedAtByKey.get(prKey) ?? observedAt);
      }
    }

    if (changedKeys.length > 0) {
      schedulerLog.debug("PR poll applied changes", {
        polled: refs.length,
        changed: changedKeys.length,
      });
    }
  }

  private ensurePollState(prKey: string, now: number): PollState {
    const existing = this.pollState.get(prKey);
    if (existing) {
      return existing;
    }
    // A newly tracked PR is "due immediately" but counts as recently active,
    // so it starts warm rather than being demoted to cold — or iceboxed — on
    // first sight.
    const created: PollState = {
      lastPolledAt: 0,
      lastChangedAt: now,
      lastInteractionAt: now,
    };
    this.pollState.set(prKey, created);
    return created;
  }

  private prunePollState(targets: PrPollTarget[]): void {
    if (this.pollState.size === 0) {
      return;
    }
    const live = new Set(targets.map((target) => target.prKey));
    for (const prKey of this.pollState.keys()) {
      if (!live.has(prKey)) {
        this.pollState.delete(prKey);
      }
    }
  }
}

function isGitLabPollBatch(batch: PrPollTarget[]): boolean {
  return parsePrRefFromUrl(batch[0]!.pr.url)?.kind === "gitlab";
}

/** Keep batch order by first due target, including interleaved GitLab projects. */
export function buildPrPollBatches(targets: PrPollTarget[]): PrPollTarget[][] {
  const batches: PrPollTarget[][] = [];
  const openBatches = new Map<string, PrPollTarget[]>();
  for (const target of targets) {
    const ref = parsePrRefFromUrl(target.pr.url);
    // Invalid URLs still get marked polled, but never reach a transport.
    // GitLab polls use the selected glab command's explicit host login.
    const key = ref?.kind === "gitlab" ? `glab/${ref.host}/${ref.owner}/${ref.repo}`
      : ref ? `${ref.kind}/${ref.host}` : "";
    const limit = ref ? FORGE_PRODUCTS[ref.kind].pollBatchSize : 1;
    let batch = openBatches.get(key);
    if (!batch) {
      batch = [];
      batches.push(batch);
      openBatches.set(key, batch);
    }
    batch.push(target);
    if (batch.length === limit) openBatches.delete(key);
  }
  return batches;
}
