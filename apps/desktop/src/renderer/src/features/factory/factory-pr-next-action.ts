/**
 * The one next step Factory offers for a pull request, chosen from the gate it
 * has actually not met, and the short message that step sends.
 *
 * Rules (the property test in `factory-pr-next-action.property.test.ts` holds
 * them):
 * - Nothing is offered while a turn or a managed review is running for the PR;
 *   the operator sees that live status instead.
 * - A step already sent for the PR's current head is not offered again.
 * - A PR that is ready to land is never offered preparation.
 * - With checks green, no review covering the head and a thread that can run
 *   one, the step is PwrAgent's own managed review, not a chat message.
 * - A message to a thread that already owns the PR never asks it to attach
 *   the PR, never mentions feedback the operator did not type, never asks for
 *   checks that already passed, and never asks for a Decisions assessment.
 */

import type { BackendSummary } from "@pwragent/shared/contracts/backend";
import type { FederationTarget } from "@pwragent/shared/contracts/federation";
import type { AppServerBackendKind } from "@pwragent/shared/contracts/normalized-app-server";
import type { FactoryEvidenceSnapshot } from "@pwragent/shared/factory-projection";
import { factoryKanbanColumn, rollupPassedAtHead, type FactoryRow } from "./factory-board";

export interface FactoryBackendReviewCatalogs {
  /** Backend summaries read for the local instance, once loaded. */
  local?: readonly BackendSummary[];
  /** Backend summaries read per remote Federation `instanceId`, once loaded. */
  remote?: ReadonlyMap<string, readonly BackendSummary[]>;
  /** Local instance ID so a remote ref to this machine reads `local`. */
  localInstanceId?: string;
}

export interface FactoryBackendReviewTarget {
  backend: AppServerBackendKind;
  federationTarget?: FederationTarget;
}

const REVIEW_CAPABLE_BACKENDS = new WeakMap<
  readonly BackendSummary[],
  ReadonlySet<AppServerBackendKind>
>();

function reviewCapableBackendsFor(
  summaries: readonly BackendSummary[],
): ReadonlySet<AppServerBackendKind> {
  const cached = REVIEW_CAPABLE_BACKENDS.get(summaries);
  if (cached) return cached;
  const capable = new Set<AppServerBackendKind>();
  for (const entry of summaries) {
    if (entry.capabilities.startReview === true) capable.add(entry.kind);
  }
  REVIEW_CAPABLE_BACKENDS.set(summaries, capable);
  return capable;
}

/**
 * True when the owning thread's backend can start PwrAgent's native managed
 * review on its owning instance. Codex always can; every other backend needs
 * `capabilities.startReview === true` from that instance's loaded summary.
 */
export function backendCanStartReview(
  target: FactoryBackendReviewTarget | undefined,
  catalogs?: FactoryBackendReviewCatalogs,
): boolean {
  if (!target) return false;
  if (target.backend === "codex") return true;
  if (!catalogs) return false;
  const remoteId = target.federationTarget?.scope === "remote"
    ? target.federationTarget.instanceId
    : undefined;
  const summaries = remoteId && remoteId !== catalogs.localInstanceId
    ? catalogs.remote?.get(remoteId)
    : catalogs.local;
  return summaries ? reviewCapableBackendsFor(summaries).has(target.backend) : false;
}

export type FactoryPrCiState = "passed" | "failed" | "pending" | "unknown";
/**
 * `missing` means no managed review covers the current head. `unknown` means
 * this surface cannot see managed reviews, so it never starts one.
 */
export type FactoryPrReviewState = "settled" | "missing" | "running" | "open_findings" | "unknown";

export type FactoryPrActionKind =
  | "start_review"
  | "fix_ci"
  | "rebase"
  | "fix_findings"
  | "check_ci"
  | "start_thread"
  | "merge"
  | "mark_ready";

const ACTION_KINDS: ReadonlySet<string> = new Set<FactoryPrActionKind>([
  "start_review", "fix_ci", "rebase", "fix_findings", "check_ci", "start_thread", "merge", "mark_ready",
]);

export function isFactoryPrActionKind(value: unknown): value is FactoryPrActionKind {
  return typeof value === "string" && ACTION_KINDS.has(value);
}

export type FactoryPrThreadState =
  | {
    kind: "attached";
    /** The owning thread has a turn running (its own, Auto-fix or Autopilot). */
    turnRunning: boolean;
    offline: boolean;
    hostLabel?: string;
    /** A message can be sent to the thread from here. */
    canMessage: boolean;
    /** PwrAgent's native review can be started on the thread from here. */
    canStartReview: boolean;
    /** Several threads own the PR and none is linked, so no one thread can be messaged. */
    ownerAmbiguous?: boolean;
  }
  | { kind: "none"; canStartThread: boolean };

export interface FactoryPrState {
  /** Open, first-party, and confirmed by GitHub. */
  open: boolean;
  draft?: boolean;
  prNumber?: number;
  headOid?: string;
  baseRef?: string;
  ci: FactoryPrCiState;
  /** Names of the checks failing at the head; the only ones a fix names. */
  failingChecks: readonly string[];
  conflicting: boolean;
  review: FactoryPrReviewState;
  openFindings?: number;
  inMergeQueue: boolean;
  /** The board's own landing verdict for the PR. */
  readyToLand: boolean;
  thread: FactoryPrThreadState;
  /** An agent other than the owning thread's turn is working the PR (an Autopilot run). */
  agentRunning?: boolean;
  /** The step Factory already sent for this PR at `headOid`, read from the persisted handoffs. */
  sentForHead?: FactoryPrActionKind;
  /** True on surfaces wired to `mergeFactoryPullRequest` (drawer / decision queue). */
  canMerge?: boolean;
  /** True on surfaces wired to `markFactoryPullRequestReady` (drawer / decision queue). */
  canMarkReady?: boolean;
  /** Preferred merge method for the repository. */
  mergeMethod?: "squash" | "merge" | "rebase";
}

/** A PR's gates without the thread that would act on them. */
export type FactoryPrGateState = Omit<FactoryPrState, "thread" | "sentForHead">;

export type FactoryPrStatusKind =
  | "closed"
  | "offline"
  | "turn_running"
  | "review_running"
  | "in_merge_queue"
  | "checks_running"
  | "checks_passed"
  | "ready_to_land"
  | "sent"
  | "unavailable";

export type FactoryPrNextAction =
  | { type: "dispatch"; action: FactoryPrActionKind; label: string }
  | { type: "status"; status: FactoryPrStatusKind; label: string; live?: boolean };

/** What a thread-less PR still needs, in the order a new thread works them. */
export type FactoryPrNeed = Exclude<FactoryPrActionKind, "start_thread" | "merge" | "mark_ready">;

export function mergeMethodVerb(method: "squash" | "merge" | "rebase" = "squash"): string {
  switch (method) {
    case "merge": return "Merge";
    case "rebase": return "Rebase";
    default: return "Squash";
  }
}

export function factoryPrMergeLabel(state: Pick<FactoryPrState, "prNumber" | "baseRef" | "mergeMethod">): string {
  const verb = mergeMethodVerb(state.mergeMethod);
  const pr = state.prNumber !== undefined ? ` #${state.prNumber}` : "";
  const base = state.baseRef?.trim() || "main";
  return `${verb} merge${pr} into ${base}`;
}

function shortOid(oid: string | undefined): string | undefined {
  return oid ? oid.slice(0, 7) : undefined;
}

function pluralFindings(count: number): string {
  return `${count} review ${count === 1 ? "finding" : "findings"}`;
}

export function factoryPrActionLabel(action: FactoryPrNeed, state: Pick<FactoryPrState, "baseRef" | "openFindings">): string {
  switch (action) {
    case "start_review": return "Start managed review";
    case "fix_ci": return "Fix failing CI";
    case "rebase": return `Rebase onto ${state.baseRef?.trim() || "target branch"}`;
    case "fix_findings": return `Fix ${pluralFindings(Math.max(1, state.openFindings ?? 1))}`;
    case "check_ci": return "Check CI";
  }
}

const START_THREAD_VERB: Record<FactoryPrNeed, string> = {
  rebase: "rebase",
  fix_ci: "fix CI",
  fix_findings: "fix findings",
  check_ci: "check CI",
  start_review: "get a review",
};

/** Everything a PR with no thread still needs, most blocking first. */
export function factoryPrNeeds(state: FactoryPrState): FactoryPrNeed[] {
  const needs: FactoryPrNeed[] = [];
  if (state.conflicting) needs.push("rebase");
  if (state.ci === "failed") needs.push("fix_ci");
  if (state.ci === "unknown") needs.push("check_ci");
  if (state.review === "open_findings") needs.push("fix_findings");
  if (state.review === "missing" || state.review === "unknown") needs.push("start_review");
  return needs;
}

/** The gate this PR has not met, as one step, or the status that explains why there is none. */
function wantedForAttached(
  state: FactoryPrState,
  thread: Extract<FactoryPrThreadState, { kind: "attached" }>,
): FactoryPrNextAction {
  const step = (action: FactoryPrNeed): FactoryPrNextAction => {
    const label = factoryPrActionLabel(action, state);
    const possible = action === "start_review" ? thread.canStartReview : thread.canMessage;
    if (thread.ownerAmbiguous) return { type: "status", status: "unavailable", label: `${label} · choose its thread` };
    return possible
      ? { type: "dispatch", action, label }
      : { type: "status", status: "unavailable", label: `${label} from its thread` };
  };
  if (state.conflicting) return step("rebase");
  if (state.ci === "failed") return step("fix_ci");
  if (state.review === "open_findings") return step("fix_findings");
  if (state.readyToLand || (state.ci === "passed" && state.review === "settled")) {
    if (state.canMerge && state.headOid) {
      return { type: "dispatch", action: "merge", label: factoryPrMergeLabel(state) };
    }
    return { type: "status", status: "ready_to_land", label: "Ready to land" };
  }
  if (state.ci === "pending") return { type: "status", status: "checks_running", label: "Checks running…", live: true };
  if (state.ci === "unknown") return step("check_ci");
  // Checks passed; review is missing, or this surface cannot see it.
  if (state.review === "missing") return step("start_review");
  return { type: "status", status: "checks_passed", label: "Checks passed" };
}

function wantedForNewThread(
  state: FactoryPrState,
  thread: Extract<FactoryPrThreadState, { kind: "none" }>,
): FactoryPrNextAction {
  if (state.readyToLand || (state.ci === "passed" && state.review === "settled")) {
    if (state.canMerge && state.headOid) {
      return { type: "dispatch", action: "merge", label: factoryPrMergeLabel(state) };
    }
    return { type: "status", status: "ready_to_land", label: "Ready to land" };
  }
  const needs = factoryPrNeeds(state);
  if (needs.length === 0) {
    return state.ci === "pending"
      ? { type: "status", status: "checks_running", label: "Checks running…", live: true }
      : { type: "status", status: "checks_passed", label: "Checks passed" };
  }
  const label = `Start thread to ${START_THREAD_VERB[needs[0]!]}`;
  return thread.canStartThread
    ? { type: "dispatch", action: "start_thread", label }
    : { type: "status", status: "unavailable", label: "No thread owns this PR" };
}

function sentLabel(action: FactoryPrActionKind, headOid: string | undefined): string {
  const head = shortOid(headOid);
  const forHead = head ? ` for ${head}` : "";
  switch (action) {
    case "start_review": return `Review requested${forHead}`;
    case "start_thread": return `Thread started${forHead}`;
    case "merge": return `Merge sent${forHead}`;
    case "mark_ready": return `Marked ready${forHead}`;
    default: return `Sent${forHead}`;
  }
}

/** The single next step for a PR, or the status that explains why there is none. */
export function factoryPrNextAction(state: FactoryPrState): FactoryPrNextAction {
  if (!state.open) return { type: "status", status: "closed", label: "Not open" };
  const thread = state.thread;
  if (thread.kind === "attached") {
    if (thread.offline) {
      return { type: "status", status: "offline", label: `${thread.hostLabel ?? "Its host"} is offline` };
    }
    if (thread.turnRunning) {
      return { type: "status", status: "turn_running", label: "Turn running in thread…", live: true };
    }
  }
  if (state.review === "running") {
    return { type: "status", status: "review_running", label: "Managed review running…", live: true };
  }
  if (state.agentRunning) return { type: "status", status: "turn_running", label: "Agent running…", live: true };
  if (state.inMergeQueue) return { type: "status", status: "in_merge_queue", label: "In merge queue", live: true };
  if (state.draft) {
    if (state.sentForHead === "mark_ready") {
      return { type: "status", status: "sent", label: sentLabel("mark_ready", state.headOid) };
    }
    if (state.canMarkReady && state.headOid) {
      return { type: "dispatch", action: "mark_ready", label: "Mark ready for review" };
    }
  }
  // A thread started for this head was asked for everything; it owns the rest.
  if (state.sentForHead === "start_thread") {
    return { type: "status", status: "sent", label: sentLabel("start_thread", state.headOid) };
  }
  const wanted = thread.kind === "attached" ? wantedForAttached(state, thread) : wantedForNewThread(state, thread);
  if (wanted.type === "dispatch" && state.sentForHead === wanted.action) {
    return {
      type: "status",
      status: "sent",
      label: wanted.action === "start_review" || wanted.action === "merge" || wanted.action === "mark_ready"
        ? sentLabel(wanted.action, state.headOid)
        : `${wanted.label} · ${sentLabel(wanted.action, state.headOid)}`,
    };
  }
  return wanted;
}

/** True when `action` would message an agent rather than invoke a native review or GitHub mutation. */
export function isFactoryPromptAction(action: FactoryPrActionKind): action is Exclude<FactoryPrActionKind, "start_review" | "merge" | "mark_ready"> {
  return action !== "start_review" && action !== "merge" && action !== "mark_ready";
}

const LEAVE_MERGE = "Leave the merge to me.";

function noteLine(feedback: string | undefined): string | undefined {
  const note = feedback?.trim();
  return note ? `My note: ${note}` : undefined;
}

function headClause(headOid: string | undefined): string {
  const head = shortOid(headOid);
  return head ? ` at head ${head}` : "";
}

function failingChecksClause(checks: readonly string[]): string {
  return checks.length ? `: ${checks.join(", ")}` : "";
}

function needLine(need: FactoryPrNeed, state: FactoryPrState): string {
  const base = state.baseRef?.trim() || "its target branch";
  switch (need) {
    case "rebase": return `- Rebase onto the latest ${base} and resolve the conflicts.`;
    case "fix_ci": return `- Fix the failing checks${failingChecksClause(state.failingChecks)}.`;
    case "check_ci": return "- Read the check results for the head and fix any that fail.";
    case "fix_findings": return `- Settle the ${pluralFindings(Math.max(1, state.openFindings ?? 1))} open on the PR: fix each on the PR branch, or record why with update_review_item.`;
    case "start_review": return state.ci === "passed"
      ? "- Start a managed review of the final head with start_review and settle its findings."
      : "- When the checks pass, start a managed review of the final head with start_review and settle its findings.";
  }
}

/**
 * The message one step sends. Only the agent-run steps have one;
 * `start_review` goes through PwrAgent's own review.
 */
export function factoryPrActionPrompt(
  action: Exclude<FactoryPrActionKind, "start_review" | "merge" | "mark_ready">,
  prUrl: string,
  state: FactoryPrState,
  feedback?: string,
): string {
  const at = headClause(state.headOid);
  const base = state.baseRef?.trim() || "its target branch";
  const lines: (string | undefined)[] = [];
  switch (action) {
    case "fix_ci":
      lines.push(
        `Checks are failing on ${prUrl}${at}${failingChecksClause(state.failingChecks)}.`,
        `Fix only ${state.failingChecks.length === 1 ? "that check" : "those checks"} on the existing PR branch, push, and wait for the rerun. ${LEAVE_MERGE}`,
      );
      break;
    case "rebase":
      lines.push(
        `${prUrl} has merge conflicts with ${base}.`,
        `Rebase the PR branch onto the latest ${base}, resolve the conflicts, push, and confirm the checks start again. ${LEAVE_MERGE}`,
      );
      break;
    case "fix_findings":
      lines.push(
        `The managed review of ${prUrl}${at} left ${pluralFindings(Math.max(1, state.openFindings ?? 1))} open.`,
        `Settle each one: fix it on the existing PR branch and push, or record why not with update_review_item. ${LEAVE_MERGE}`,
      );
      break;
    case "check_ci":
      lines.push(
        `Factory has not seen check results for ${prUrl}${at}.`,
        `Read them. If a check fails, fix it on the existing PR branch and push; if they pass, change nothing. ${LEAVE_MERGE}`,
      );
      break;
    case "start_thread": {
      const needs = factoryPrNeeds(state);
      lines.push(
        `Take over ${prUrl}${at}. Attach it to this thread with attach_thread_pull_request and work on its existing branch.`,
        needs.length ? ["It still needs:", ...needs.map((need) => needLine(need, state))].join("\n") : undefined,
        LEAVE_MERGE,
      );
      break;
    }
  }
  lines.push(noteLine(feedback));
  return lines.filter(Boolean).join("\n\n");
}

function rowCi(row: FactoryRow, evidence: FactoryEvidenceSnapshot | undefined): FactoryPrCiState {
  if (evidence && evidence.revisionState === "current") {
    const failed = evidence.ci === "failed" || evidence.ci === "conflict"
      || evidence.receipts.some((receipt) => (receipt.kind === "test" || receipt.kind === "integration")
        && (receipt.status === "failed" || receipt.status === "conflict"));
    if (failed) return "failed";
    if (evidence.ci === "passed" || evidence.ci === "absent" || rollupPassedAtHead(row.pr, evidence)) return "passed";
    if (evidence.ci === "pending") return "pending";
  }
  switch (row.pr?.activity?.checks) {
    case "passed":
    case "absent":
      return "passed";
    case "failed": return "failed";
    case "pending": return "pending";
    default: return "unknown";
  }
}

function rowFailingChecks(evidence: FactoryEvidenceSnapshot | undefined): string[] {
  if (!evidence || evidence.revisionState !== "current") return [];
  const names = evidence.receipts
    .filter((receipt) => (receipt.kind === "test" || receipt.kind === "integration")
      && (receipt.status === "failed" || receipt.status === "conflict"))
    .map((receipt) => receipt.name.trim())
    .filter(Boolean);
  return [...new Set(names)];
}

function rowReview(row: FactoryRow): FactoryPrReviewState {
  const managed = row.pr?.localState?.managedReview;
  if (managed) return managed;
  return row.run?.review.settled && row.run.review.openBlockers === 0 ? "settled" : "missing";
}

/** A Factory board row's PR gates, before the thread that would act on them is known. */
export function factoryRowPrGates(row: FactoryRow, rowEvidence?: FactoryEvidenceSnapshot): FactoryPrGateState {
  const pr = row.pr;
  const evidence = rowEvidence ?? row.evidence;
  const queue = pr?.localState?.mergeQueueState;
  const review = rowReview(row);
  const headOid = evidence?.revision?.headOid ?? pr?.revision?.headOid;
  return {
    open: Boolean(pr && pr.lifecycle === "open" && pr.firstParty),
    ...(pr?.draft ? { draft: true } : {}),
    ...(pr?.number !== undefined ? { prNumber: pr.number } : {}),
    ...(headOid ? { headOid } : {}),
    ci: rowCi(row, evidence),
    failingChecks: rowFailingChecks(evidence),
    conflicting: pr?.localState?.mergeable === "conflicting",
    review,
    ...(review === "open_findings" ? { openFindings: pr?.localState?.openReviewFindings ?? 1 } : {}),
    inMergeQueue: queue === "queued" || queue === "group_checks_running" || queue === "merging"
      || Boolean(row.run?.queuedInMergeQueue),
    readyToLand: factoryKanbanColumn({ ...row, evidence }) === "Ready to land",
    // `localState.agentRunning` also covers a running managed review, which has its own status.
    ...(row.run?.status === "active" || (pr?.localState?.agentRunning && review !== "running")
      ? { agentRunning: true }
      : {}),
  };
}

/** A Factory board row's PR, as the state its next step is chosen from. */
export function factoryRowPrState(
  row: FactoryRow,
  params: {
    evidence?: FactoryEvidenceSnapshot;
    thread: FactoryPrThreadState;
    sentForHead?: FactoryPrActionKind;
  },
): FactoryPrState {
  return {
    ...factoryRowPrGates(row, params.evidence),
    thread: params.thread,
    ...(params.sentForHead ? { sentForHead: params.sentForHead } : {}),
  };
}
