import { createHash, randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { ForgeAgentToolAccess } from "@pwragent/shared/contracts/forge-agent-tools";
import {
  activeFactoryHandback,
  BUILTIN_PR_LATE_WORKFLOW_ID,
  factoryBlockingReason,
  factoryHandbackMismatchReason,
  factoryHandbackSteps,
  type FactoryLocalItem,
  type FactoryProjectSetupSnapshot,
  type FactoryPublicationHandback,
  type FactoryPublicationHandbackPreview,
  type FactoryPublicationHandbackRequest,
  type FactoryPublicationHandbackResponse,
  type FactoryWorkflowLibrarySnapshot,
  type FactoryWorkflowLogEntry,
  type FactoryWorkflowRun,
} from "@pwragent/shared/factory-workflow";
import type { FactoryAutomaticSchedulerPorts } from "../factory-automatic-scheduler";
import { findFactoryLaunchPull } from "../factory-launch-forge";
import { hasPendingCreateReceiptForBranch, publicationReceipts } from "../factory-launch-publish";
import { operatorPublicationPending } from "../factory-operator-publication";
import type { ForgeCiClient } from "../pr-status/forge-ci-client";
import type { GitHubRepoRef } from "../pr-status/git-remote";
import { hasFactoryAutomaticWorkflowGrant, isFactoryProjectTracked, type FactoryTrackingConfigSlice } from "./factory-local-authority";

export type HandbackConfigSlice = FactoryTrackingConfigSlice & {
  workflowLibrary?: FactoryWorkflowLibrarySnapshot;
};

/**
 * Digests the thread's live PR Late enrollment state without changing `policyKey`.
 * Leaving live PR Late (observe, untracked, excluded, or Semi-auto off) and later
 * re-enrolling changes or invalidates this digest and ends any active handback.
 */
export function factoryHandbackEnrollmentDigest(
  projectKey: string,
  config: HandbackConfigSlice | undefined,
  threadRef: string,
): string {
  const assignment = config?.workflowLibrary?.assignments[projectKey];
  const workflowId = assignment?.workflowId ?? "";
  const mode = assignment?.automation?.mode ?? "";
  const tracked = isFactoryProjectTracked(projectKey, config);
  const excluded = assignment?.automation?.excludedThreadRefs.includes(threadRef) === true;
  const semiAuto = hasFactoryAutomaticWorkflowGrant(projectKey, config);
  return createHash("sha256")
    .update(JSON.stringify(["pr-late-enrollment-v1", projectKey, workflowId, mode, tracked, excluded, semiAuto]))
    .digest("hex");
}

export function isThreadEnrolledInPrLate(
  projectKey: string,
  config: HandbackConfigSlice | undefined,
  threadRef: string,
): boolean {
  const assignment = config?.workflowLibrary?.assignments[projectKey];
  return assignment?.workflowId === BUILTIN_PR_LATE_WORKFLOW_ID
    && assignment.automation?.mode === "live"
    && isFactoryProjectTracked(projectKey, config)
    && !assignment.automation.excludedThreadRefs.includes(threadRef);
}

export function factoryHandbackPreviewDigest(
  preview: Omit<FactoryPublicationHandbackPreview, "digest">,
): string {
  return createHash("sha256")
    .update(JSON.stringify([
      "pr-late-handback-preview-v1",
      preview.projectKey,
      preview.backend,
      preview.threadId,
      preview.threadRef,
      preview.repository,
      preview.branch,
      preview.headOid,
      preview.baseBranch,
      preview.policyKey,
      preview.enrollment,
      preview.blocking,
      preview.steps,
      preview.heldClaim ?? null,
      preview.forgeAccess,
    ]))
    .digest("hex");
}

function journalDigest(parts: unknown[]): string {
  return createHash("sha256").update(JSON.stringify(parts)).digest("hex");
}

/**
 * Verifies all four requirements for handing back a settled post-turn UX hold:
 * 1. `uxHold` is set on an `investigate` or `review` claim.
 * 2. The journal's latest recorded attempt for that claim has a terminal receipt.
 * 3. The thread's active turn (if any) is not the claim's turn.
 * 4. No managed review is live for this thread.
 */
export function isSettledUxHoldClaim(params: {
  run: FactoryWorkflowRun | undefined;
  evidenceDir: string;
  activeTurnId?: string;
  liveReviewRunning: boolean;
}): { claimId: string; stepId: string; turnId?: string } | undefined {
  const { run, evidenceDir, activeTurnId, liveReviewRunning } = params;
  const running = run?.running;
  const claim = running?.claim;
  if (!run || !running?.uxHold || !claim || running.manualActionId || running.quotaHold || liveReviewRunning) {
    return undefined;
  }
  if (running.stepId !== "investigate" && running.stepId !== "review") return undefined;
  if (activeTurnId && running.turnId && activeTurnId === running.turnId) return undefined;

  const reviewsDir = join(evidenceDir, "reviews");
  const file = (key: string) => join(reviewsDir, journalDigest([key]) + ".json");
  const readJson = <T>(key: string): T | undefined => {
    try {
      return JSON.parse(readFileSync(file(key), "utf8")) as T;
    } catch {
      return undefined;
    }
  };
  let latest: { turnId?: string } | undefined;
  for (let round = 0; round <= 3; round++) {
    const attemptKey = "review-" + journalDigest([claim.claimId, round]);
    if (!existsSync(file(attemptKey))) break;
    const start = readJson<{ turnId?: string }>(attemptKey + ".start");
    if (!start?.turnId) return undefined;
    latest = start;
  }
  if (!latest?.turnId) return undefined;
  if (activeTurnId && activeTurnId === latest.turnId) return undefined;
  const terminalKey = "turn-" + journalDigest([run.backend, run.threadId, latest.turnId]) + ".end";
  const terminal = readJson<string>(terminalKey);
  if (!terminal || !["completed", "interrupted", "failed", "cancelled", "canceled"].includes(terminal)) {
    return undefined;
  }
  return { claimId: claim.claimId, stepId: running.stepId, turnId: latest.turnId };
}

function appendHandbackLog(
  run: FactoryWorkflowRun,
  headOid: string,
  at: number,
  detail: string,
): FactoryWorkflowRun {
  const entry: FactoryWorkflowLogEntry = {
    stepId: "open_pr",
    stepLabel: "Open PR",
    event: "note",
    headOid,
    at,
    detail,
  };
  return {
    ...run,
    log: [...(run.log ?? []), entry].slice(-24),
    updatedAt: at,
  };
}

export function endFactoryPublicationHandback(
  store: FactoryAutomaticSchedulerPorts["store"],
  run: FactoryWorkflowRun,
  endReason: string,
  at: number,
): FactoryWorkflowRun | undefined {
  const current = run.handback;
  if (!current || current.state !== "active") return undefined;
  const ended: FactoryPublicationHandback = {
    ...current,
    state: "ended",
    endedAt: at,
    endReason,
  };
  const next = appendHandbackLog(
    { ...run, handback: ended },
    current.headOid,
    at,
    `Handback ended: ${endReason}. PR Late owns publication again.`,
  );
  return store.compareAndSet(run, next) ? next : undefined;
}

const inFlightHandbackPublishes = new Set<string>();

function inFlightKey(backend: FactoryWorkflowRun["backend"], threadId: string): string {
  return `${backend}\u0000${threadId}`;
}

/** Acquires an exclusive in-process publish guard for this thread; returns release fn or undefined if busy. */
export function acquireHandbackPublishInFlight(
  backend: FactoryWorkflowRun["backend"],
  threadId: string,
): (() => void) | undefined {
  const key = inFlightKey(backend, threadId);
  if (inFlightHandbackPublishes.has(key)) return undefined;
  inFlightHandbackPublishes.add(key);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    inFlightHandbackPublishes.delete(key);
  };
}

export function isHandbackPublishInFlight(
  backend: FactoryWorkflowRun["backend"],
  threadId: string,
): boolean {
  return inFlightHandbackPublishes.has(inFlightKey(backend, threadId));
}

function handbackOperatorPendingItem(handback: FactoryPublicationHandback): FactoryLocalItem {
  return {
    workflowId: BUILTIN_PR_LATE_WORKFLOW_ID,
    projectKey: handback.projectKey,
    ownerProjectKey: handback.projectKey,
    backend: handback.backend,
    threadId: handback.threadId,
    threadRef: handback.threadRef,
    worktreePath: handback.worktreePath,
    branch: handback.branch,
    headOid: handback.headOid,
    baseBranch: handback.baseBranch,
  } as FactoryLocalItem;
}

export function transitionHandbackToPublishing(
  store: FactoryAutomaticSchedulerPorts["store"],
  backend: FactoryWorkflowRun["backend"],
  threadId: string,
  handbackId: string,
  at: number,
  attemptToken: string,
): FactoryWorkflowRun | undefined {
  const run = store.get(backend, threadId);
  if (!run?.handback || run.handback.id !== handbackId) return undefined;
  // Only one attempt may move `active` -> `publishing`; never admit a second concurrent caller.
  if (run.handback.state !== "active") return undefined;
  const next: FactoryWorkflowRun = {
    ...run,
    handback: { ...run.handback, state: "publishing", attemptToken },
    updatedAt: at,
  };
  return store.compareAndSet(run, next) ? next : undefined;
}

export function revertHandbackToActive(
  store: FactoryAutomaticSchedulerPorts["store"],
  backend: FactoryWorkflowRun["backend"],
  threadId: string,
  handbackId: string,
  at: number,
  attemptToken: string,
): boolean {
  const run = store.get(backend, threadId);
  if (!run?.handback || run.handback.id !== handbackId || run.handback.state !== "publishing") return false;
  if (!attemptToken || run.handback.attemptToken !== attemptToken) return false;
  const { attemptToken: _cleared, ...rest } = run.handback;
  const next: FactoryWorkflowRun = {
    ...run,
    handback: { ...rest, state: "active" },
    updatedAt: at,
  };
  return store.compareAndSet(run, next);
}

export function completeHandbackPublished(
  store: FactoryAutomaticSchedulerPorts["store"],
  backend: FactoryWorkflowRun["backend"],
  threadId: string,
  handbackId: string,
  prNumber: number,
  prUrl: string,
  at: number,
): boolean {
  const run = store.get(backend, threadId);
  if (!run?.handback || run.handback.id !== handbackId) return false;
  if (run.handback.state === "published" && run.handback.prNumber === prNumber) return true;
  if (run.handback.state !== "publishing" && run.handback.state !== "active") return false;
  const { attemptToken: _cleared, ...rest } = run.handback;
  const next = appendHandbackLog(
    {
      ...run,
      handback: { ...rest, state: "published", prNumber, prUrl },
    },
    run.handback.headOid,
    at,
    `Opened PR #${prNumber} from publication handback.`,
  );
  return store.compareAndSet(run, next);
}

/**
 * If the process crashed after CAS-entering `publishing` but before reserving a
 * durable create receipt on disk (base or post-closed-PR generation), no GitHub
 * create was ever sent. Guarded against live in-flight creates in this process.
 */
export async function recoverUnreservedPublishingHandback(params: {
  directory: string;
  store: FactoryAutomaticSchedulerPorts["store"];
  run: FactoryWorkflowRun;
  origin: GitHubRepoRef & { remoteName?: string };
  now: number;
}): Promise<FactoryWorkflowRun> {
  const { directory, store, run, origin, now } = params;
  const handback = run.handback;
  if (!handback || handback.state !== "publishing") return run;
  if (isHandbackPublishInFlight(run.backend, run.threadId)) return run;
  const [hasCreate, hasPending] = await Promise.all([
    hasPendingCreateReceiptForBranch(directory, origin, handback.branch),
    operatorPublicationPending(directory, handbackOperatorPendingItem(handback)),
  ]);
  if (hasCreate || hasPending) return run;
  // Re-check in-flight guard after async filesystem reads so a live create cannot be raced.
  if (isHandbackPublishInFlight(run.backend, run.threadId)) return run;
  const { attemptToken: _cleared, ...rest } = handback;
  const recovered: FactoryWorkflowRun = {
    ...run,
    handback: { ...rest, state: "active" },
    updatedAt: now,
  };
  return store.compareAndSet(run, recovered) ? recovered : (store.get(run.backend, run.threadId) ?? run);
}

export interface FactoryPublicationHandbackPorts {
  evidenceDir: string;
  leaseHeld(): boolean;
  readConfig(): HandbackConfigSlice | undefined;
  readItem(projectKey: string, backend: FactoryWorkflowRun["backend"], threadId: string): Promise<FactoryLocalItem | undefined>;
  readSetup(projectKey: string): Promise<FactoryProjectSetupSnapshot>;
  resolveOrigin(projectKey: string): Promise<(GitHubRepoRef & { remoteName?: string }) | undefined>;
  /** Validates live checkout identity, scope, and repository matching against the real worktree. */
  validateCheckout?(
    item: FactoryLocalItem,
    origin: GitHubRepoRef & { remoteName?: string },
  ): Promise<string | undefined>;
  resolveForgeAccess(
    backend: FactoryWorkflowRun["backend"],
    threadId: string,
    origin: GitHubRepoRef,
  ): Promise<ForgeAgentToolAccess>;
  isForgeEnabled(provider: "github"): boolean;
  isOpeningPullRequest(backend: FactoryWorkflowRun["backend"], threadId: string): boolean;
  isSchedulerBusy(itemKey: string): boolean;
  activeTurnId(backend: FactoryWorkflowRun["backend"], threadId: string): string | undefined;
  isLiveReviewRunning(backend: FactoryWorkflowRun["backend"], threadId: string): boolean;
  requestGithub: ForgeCiClient["requestGithub"];
  store: FactoryAutomaticSchedulerPorts["store"];
  now?: () => number;
}

type EvaluatedHandback =
  | { ok: true; preview: FactoryPublicationHandbackPreview; item: FactoryLocalItem; run: FactoryWorkflowRun | undefined }
  | { ok: false; refusal: string };

async function evaluateHandback(
  ports: FactoryPublicationHandbackPorts,
  projectKey: string,
  backend: FactoryWorkflowRun["backend"],
  threadId: string,
  checkGithub: boolean,
): Promise<EvaluatedHandback> {
  if (!ports.leaseHeld()) {
    return { ok: false, refusal: "Another PwrAgent process runs Factory for this profile." };
  }
  const item = await ports.readItem(projectKey, backend, threadId);
  if (!item || item.peer || item.workflowId !== BUILTIN_PR_LATE_WORKFLOW_ID || item.prMode !== "late") {
    return { ok: false, refusal: "This local PR Late thread is no longer eligible. Refresh Factory." };
  }
  const config = ports.readConfig();
  const ownedProject = item.ownerProjectKey ?? item.projectKey;
  if (ownedProject !== projectKey || !isThreadEnrolledInPrLate(projectKey, config, item.threadRef)) {
    return { ok: false, refusal: "This thread is no longer enrolled in live PR Late." };
  }
  const setup = await ports.readSetup(projectKey);
  if (setup.automation.paused) {
    return { ok: false, refusal: "Automation is paused. Resume it in PR Late setup." };
  }
  if (!["semi_auto", "enforce"].includes(setup.effectiveMode)) {
    return { ok: false, refusal: `Factory policy is ${setup.effectiveMode}. Check project grants.` };
  }
  if (!setup.tracked || !setup.ownership.complete || !setup.eligibleThreadRefs.includes(item.threadRef)) {
    return { ok: false, refusal: "Confirm project ownership and eligibility in PR Late setup." };
  }
  if (item.detached || !item.branch || !item.worktreePath || !item.headOid || !item.git.baseTipCommit || !item.policyKey
    || item.branch === item.baseBranch || !(Number(item.git.baseAheadCommitCount) > 0)) {
    return { ok: false, refusal: "Check out a work branch with commits ahead of the base and refresh Factory." };
  }
  if (item.git.dirtyFiles || item.git.untrackedFiles || item.git.rebaseInProgress || item.git.conflictedFiles?.length) {
    return { ok: false, refusal: "Commit or set aside unfinished edits and resolve conflicts." };
  }
  if (item.review.status === "running" || item.review.open > 0 || ports.isLiveReviewRunning(backend, threadId)) {
    return { ok: false, refusal: "Finish the review and resolve its findings." };
  }
  if (ports.isOpeningPullRequest(backend, threadId)) {
    return { ok: false, refusal: "Factory is already opening a pull request for this thread." };
  }
  if (isHandbackPublishInFlight(backend, threadId)) {
    return { ok: false, refusal: "The thread is already opening this PR." };
  }
  if (await operatorPublicationPending(ports.evidenceDir, item)) {
    return { ok: false, refusal: "A PR request may already have reached GitHub. Check GitHub first." };
  }
  if (ports.isSchedulerBusy(item.key)) {
    return { ok: false, refusal: "Factory is checking this branch. Wait a moment and try again." };
  }

  const run = ports.store.get(backend, threadId);
  if (run?.handback?.state === "publishing") {
    return { ok: false, refusal: "A PR request may already have reached GitHub. Check GitHub first." };
  }
  if (run?.handback?.state === "published" && run.handback.headOid === item.headOid) {
    const label = run.handback.prNumber ? `PR #${run.handback.prNumber}` : "A pull request";
    return { ok: false, refusal: `${label} was already opened for this commit.` };
  }
  let heldClaim: { claimId: string; stepId: string; turnId?: string } | undefined;
  const running = run?.running;
  if (running) {
    if (running.quotaHold) {
      const label = item.plan.find((entry) => entry.step.id === running.stepId)?.step.label ?? running.stepId;
      return { ok: false, refusal: `${label} is waiting for quota and still holds its claim.` };
    }
    const settled = isSettledUxHoldClaim({
      run,
      evidenceDir: ports.evidenceDir,
      activeTurnId: ports.activeTurnId(backend, threadId),
      liveReviewRunning: ports.isLiveReviewRunning(backend, threadId),
    });
    if (!settled) {
      const label = item.plan.find((entry) => entry.step.id === running.stepId)?.step.label ?? running.stepId;
      return { ok: false, refusal: `${label} is running. Wait for it to finish.` };
    }
    heldClaim = settled;
  }

  const origin = await ports.resolveOrigin(projectKey);
  if (!origin || origin.host !== "github.com") {
    return { ok: false, refusal: "This project has no confirmed GitHub origin." };
  }
  if (ports.validateCheckout) {
    const checkoutRefusal = await ports.validateCheckout(item, origin);
    if (checkoutRefusal) {
      return { ok: false, refusal: checkoutRefusal };
    }
  }
  if (await hasPendingCreateReceiptForBranch(ports.evidenceDir, origin, item.branch)) {
    return { ok: false, refusal: "A PR request may already have reached GitHub. Check GitHub first." };
  }
  if (!ports.isForgeEnabled("github")) {
    return { ok: false, refusal: "Agent forge tools doesn't let this thread open pull requests." };
  }
  const forgeAccess = await ports.resolveForgeAccess(backend, threadId, origin);
  if (forgeAccess === "off") {
    return { ok: false, refusal: "Agent forge tools doesn't let this thread open pull requests." };
  }

  const target = {
    branch: item.branch,
    headOid: item.headOid,
    worktreePath: item.worktreePath,
    baseBranch: item.baseBranch,
    baseOid: item.git.baseTipCommit,
    origin,
    remote: origin.remoteName ?? "origin",
    authorize: async () => {},
  };

  if (checkGithub) {
    const closed = new Set<number>();
    let existing;
    try {
      existing = await findFactoryLaunchPull(target, ports.requestGithub, closed, false, true, {
        allowDraftAny: true,
        reportClosedAtHead: true,
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : "";
      if (message.includes("for this commit is closed.") || message.includes("already exists")
        || message.includes("Several PRs match") || message.includes("Check the existing PR")) {
        return { ok: false, refusal: message };
      }
      return { ok: false, refusal: "Couldn't check GitHub for an existing PR." };
    }
    if (existing) {
      return { ok: false, refusal: `PR #${existing.prNumber} already exists for this branch. Refresh Factory.` };
    }
    for (const claimId of ["operator-ready", "operator-draft"] as const) {
      const receipts = publicationReceipts(ports.evidenceDir, target, {
        ...target,
        backend,
        threadId,
        ownerProjectKey: projectKey,
        baseOid: "",
        policyKey: "",
        claimId,
      });
      const suffix = await receipts.generation(new Set(closed));
      if (await receipts.prior("create" + suffix)) {
        return { ok: false, refusal: "A PR request may already have reached GitHub. Check GitHub first." };
      }
    }
  }

  const blocking = factoryBlockingReason(item) ?? {
    source: "denied" as const,
    stepId: item.disposition.nextStep?.step.id ?? "open_pr",
    stepLabel: item.disposition.nextStep?.step.label ?? "Open PR",
    reason: item.disposition.reasonLine || "PR Late owns publication for this branch.",
    headOid: item.headOid,
    recoverable: true,
  };
  const enrollment = factoryHandbackEnrollmentDigest(projectKey, config, item.threadRef);
  const steps = factoryHandbackSteps(item);
  const previewBase: Omit<FactoryPublicationHandbackPreview, "digest"> = {
    projectKey,
    backend,
    threadId,
    threadRef: item.threadRef,
    title: item.title,
    repository: `${origin.owner}/${origin.repo}`,
    branch: item.branch,
    headOid: item.headOid,
    baseBranch: item.baseBranch,
    baseOid: item.git.baseTipCommit,
    policyKey: item.policyKey,
    enrollment,
    blocking,
    steps,
    forgeAccess,
    ...(heldClaim ? { heldClaim } : {}),
  };
  return {
    ok: true,
    preview: { ...previewBase, digest: factoryHandbackPreviewDigest(previewBase) },
    item,
    run,
  };
}

export async function handleFactoryPublicationHandbackAction(
  ports: FactoryPublicationHandbackPorts,
  request: FactoryPublicationHandbackRequest,
): Promise<FactoryPublicationHandbackResponse> {
  const now = ports.now?.() ?? Date.now();
  if (request.action === "preview") {
    const evaluated = await evaluateHandback(ports, request.projectKey, request.backend, request.threadId, true);
    if (!evaluated.ok) {
      return { ok: false, action: "preview", refusal: evaluated.refusal };
    }
    return { ok: true, action: "preview", preview: evaluated.preview, digest: evaluated.preview.digest };
  }

  if (request.action === "confirm") {
    if (!request.digest?.trim()) {
      throw new Error("The branch or its evidence changed. Review it again.");
    }
    const evaluated = await evaluateHandback(ports, request.projectKey, request.backend, request.threadId, false);
    if (!evaluated.ok) {
      throw new Error(evaluated.refusal);
    }
    const { preview, run } = evaluated;
    if (preview.digest !== request.digest) {
      throw new Error("The branch or its evidence changed. Review it again.");
    }
    const existing = run?.handback;
    if (existing?.state === "active"
      && !factoryHandbackMismatchReason(existing, {
        projectKey: preview.projectKey,
        worktreePath: evaluated.item.worktreePath,
        branch: preview.branch,
        headOid: preview.headOid,
        baseBranch: preview.baseBranch,
        policyKey: preview.policyKey,
        enrollment: preview.enrollment,
      })) {
      // Idempotent duplicate confirm returns the same receipt with 0 SQLite writes.
      return { ok: true, action: "confirm", handback: existing, reused: true };
    }
    const handback: FactoryPublicationHandback = {
      id: randomUUID(),
      state: "active",
      projectKey: preview.projectKey,
      backend: preview.backend,
      threadId: preview.threadId,
      threadRef: preview.threadRef,
      worktreePath: evaluated.item.worktreePath!,
      branch: preview.branch,
      headOid: preview.headOid,
      baseBranch: preview.baseBranch,
      policyKey: preview.policyKey,
      baseOid: preview.baseOid,
      enrollment: preview.enrollment,
      blocking: preview.blocking,
      steps: preview.steps,
      ...(preview.heldClaim ? { heldClaim: preview.heldClaim } : {}),
      confirmedAt: now,
    };
    const baseRun: FactoryWorkflowRun = run ?? {
      backend: request.backend,
      threadId: request.threadId,
      workflowId: BUILTIN_PR_LATE_WORKFLOW_ID,
      done: [],
      resumedGates: [],
      updatedAt: now,
    };
    const next = appendHandbackLog(
      { ...baseRun, handback },
      preview.headOid,
      now,
      `Publication handed to thread for ${preview.branch} at ${preview.headOid.slice(0, 10)}.`,
    );
    // Synchronous recheck right before CAS after any awaited evaluation work.
    const liveConfig = ports.readConfig();
    const liveEnrollment = factoryHandbackEnrollmentDigest(preview.projectKey, liveConfig, preview.threadRef);
    const liveActiveTurn = ports.activeTurnId(request.backend, request.threadId);
    if (!ports.leaseHeld()
      || ports.isSchedulerBusy(evaluated.item.key)
      || ports.isOpeningPullRequest(request.backend, request.threadId)
      || ports.isLiveReviewRunning(request.backend, request.threadId)
      || isHandbackPublishInFlight(request.backend, request.threadId)
      || !isThreadEnrolledInPrLate(preview.projectKey, liveConfig, preview.threadRef)
      || liveEnrollment !== preview.enrollment
      || (preview.heldClaim?.turnId && liveActiveTurn === preview.heldClaim.turnId)) {
      throw new Error("The branch or its evidence changed. Review it again.");
    }
    if (!ports.store.compareAndSet(run, next)) {
      // Re-check for concurrent duplicate confirm winning CAS.
      const raced = ports.store.get(request.backend, request.threadId)?.handback;
      if (raced?.state === "active"
        && !factoryHandbackMismatchReason(raced, {
          projectKey: preview.projectKey,
          worktreePath: evaluated.item.worktreePath,
          branch: preview.branch,
          headOid: preview.headOid,
          baseBranch: preview.baseBranch,
          policyKey: preview.policyKey,
          enrollment: preview.enrollment,
        })) {
        return { ok: true, action: "confirm", handback: raced, reused: true };
      }
      throw new Error("The branch or its evidence changed. Review it again.");
    }
    return { ok: true, action: "confirm", handback };
  }

  // action === "return"
  if (!ports.leaseHeld()) {
    throw new Error("Another PwrAgent process runs Factory for this profile.");
  }
  if (isHandbackPublishInFlight(request.backend, request.threadId)) {
    throw new Error("The thread is already opening this PR.");
  }
  let run = ports.store.get(request.backend, request.threadId);
  let current = run?.handback;
  if (!run || !current || current.id !== request.handbackId) {
    throw new Error("This publication handback is no longer active. Refresh Factory.");
  }
  if (current.state === "published") {
    throw new Error("A PR was already opened from this handback.");
  }
  if (current.state === "ended") {
    return { ok: true, action: "return", handback: current };
  }
  const origin = await ports.resolveOrigin(current.projectKey);
  if (current.state === "publishing") {
    if (!origin || origin.host !== "github.com") {
      throw new Error("The thread is already opening this PR.");
    }
    run = await recoverUnreservedPublishingHandback({
      directory: ports.evidenceDir,
      store: ports.store,
      run,
      origin,
      now,
    });
    current = run.handback;
    if (!current || current.id !== request.handbackId) {
      throw new Error("This publication handback is no longer active. Refresh Factory.");
    }
    if (current.state === "publishing") {
      throw new Error("A PR request may already have reached GitHub. Check GitHub first.");
    }
    if (current.state === "published") {
      throw new Error("A PR was already opened from this handback.");
    }
    if (current.state === "ended") {
      return { ok: true, action: "return", handback: current };
    }
  }
  // Never accept Return if a create receipt or pending operator publication exists on disk.
  const [hasCreate, hasPending] = await Promise.all([
    origin && origin.host === "github.com"
      ? hasPendingCreateReceiptForBranch(ports.evidenceDir, origin, current.branch)
      : Promise.resolve(false),
    operatorPublicationPending(ports.evidenceDir, handbackOperatorPendingItem(current)),
  ]);
  if (hasCreate || hasPending || isHandbackPublishInFlight(request.backend, request.threadId)) {
    throw new Error("A PR request may already have reached GitHub. Check GitHub first.");
  }
  const updated = endFactoryPublicationHandback(ports.store, run, "the operator returned it", now);
  if (!updated?.handback) {
    const latest = ports.store.get(request.backend, request.threadId)?.handback;
    if (latest?.id === request.handbackId && latest.state === "publishing") {
      throw new Error("The thread is already opening this PR.");
    }
    if (latest?.id === request.handbackId && latest.state === "ended") {
      return { ok: true, action: "return", handback: latest };
    }
    throw new Error("The handback changed. Refresh Factory.");
  }
  return { ok: true, action: "return", handback: updated.handback };
}

/**
 * Checks all runs that hold an active handback against live checkout/enrollment
 * state and ends any that drifted or left PR Late. Bounded by active handbacks.
 */
export async function reconcileActivePublicationHandbacks(ports: {
  store: FactoryAutomaticSchedulerPorts["store"] & { listWithHandback?: () => FactoryWorkflowRun[] };
  readConfig(): HandbackConfigSlice | undefined;
  evidenceDir?: string;
  resolveOrigin?: (projectKey: string) => Promise<(GitHubRepoRef & { remoteName?: string }) | undefined>;
  readCheckout?: (backend: FactoryWorkflowRun["backend"], threadId: string) => Promise<{
    worktreePath?: string;
    branch?: string;
    detached?: boolean;
    headOid?: string;
    baseBranch?: string;
    policyKey?: string;
  } | undefined>;
  now?: () => number;
}): Promise<number> {
  const runs = ports.store.listWithHandback?.() ?? [];
  if (!runs.length) return 0;
  const config = ports.readConfig();
  const now = ports.now?.() ?? Date.now();
  let endedCount = 0;
  for (let run of runs) {
    let handback = run.handback;
    if (!handback) continue;
    if (handback.state === "publishing" && ports.evidenceDir && ports.resolveOrigin
      && !isHandbackPublishInFlight(run.backend, run.threadId)) {
      const origin = await ports.resolveOrigin(handback.projectKey).catch(() => undefined);
      if (origin && origin.host === "github.com") {
        run = await recoverUnreservedPublishingHandback({
          directory: ports.evidenceDir,
          store: ports.store,
          run,
          origin,
          now,
        });
        handback = run.handback;
      }
    }
    if (!handback || handback.state !== "active") continue;
    const enrolled = isThreadEnrolledInPrLate(handback.projectKey, config, handback.threadRef);
    const enrollment = factoryHandbackEnrollmentDigest(handback.projectKey, config, handback.threadRef);
    const checkout = enrolled && ports.readCheckout
      ? await ports.readCheckout(run.backend, run.threadId).catch(() => undefined)
      : undefined;
    const mismatch = factoryHandbackMismatchReason(handback, {
      enrolled,
      enrollment,
      ...(checkout ? { ...checkout, requireCheckout: true } : {}),
    });
    if (!mismatch) continue;
    if (endFactoryPublicationHandback(ports.store, run, mismatch, now)) {
      endedCount += 1;
    }
  }
  return endedCount;
}

export function hasActiveOrPublishingHandback(item: Pick<FactoryLocalItem, "run" | "projectKey" | "ownerProjectKey" | "worktreePath" | "branch" | "headOid" | "baseBranch" | "policyKey">): boolean {
  return Boolean(activeFactoryHandback(item));
}
