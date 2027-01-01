/**
 * View models, shared health thresholds, and pure derivations for Factory's
 * guided setup, unified authority summary, landing gates, dry-run plan,
 * read health, action receipts, fleet health strip, and stall recovery.
 *
 * Placed in `@pwragent/shared` so owner-core and the desktop renderer consume
 * the exact same single source of truth without violating package boundaries.
 */

import type { FactoryAutopilotMode } from "./factory-autopilot";
import { FACTORY_OPEN_PR_AUTHORITY_LABELS, type FactoryOpenPrAuthority } from "./factory-workflow";
import type {
  FactoryDeliveryLoopDispatchHold,
  FactoryDeliveryLoopIssueInput,
  FactoryDeliveryLoopPlannedAction,
  FactoryDeliveryLoopSnapshot,
  FactoryTrackerKind,
} from "./factory-delivery-loop";
import type { FactoryFederationRepositoryPolicySummary } from "./factory-refinery";

// ---------------------------------------------------------------------------
// Shared timing thresholds (DESIGN_SPEC §7.2, §7.4, §16)
// ---------------------------------------------------------------------------

export const FACTORY_HEALTH_THRESHOLDS_MS = {
  /** Worker with no step progress for 5–15m (host online) becomes `stale`. */
  staleWorkerMs: 5 * 60_000,
  /** Worker with no step progress for ≥15m becomes `stuck` / `stalled`. */
  stalledWorkerMs: 15 * 60_000,
  /** A read source failing for ≥5m produces a `read` problem in Stuck. */
  readProblemMs: 5 * 60_000,
  /** Host heartbeat missed for ≥2m marks the host offline. */
  hostOfflineMs: 2 * 60_000,
  /** Action receipt ack timeout before transitioning to `failed`. */
  receiptAckTimeoutMs: 10_000,
  /** Action receipt accepted wait before transitioning to `slow`. */
  receiptSlowMs: 60_000,
  /** Auto-dismiss window for a materialized receipt once unselected. */
  receiptAutoDismissMs: 5 * 60_000,
} as const;

// ---------------------------------------------------------------------------
// Shared host reference
// ---------------------------------------------------------------------------

export interface FactoryHostRef {
  hostId: string;
  label: string;
  local: boolean;
  online: boolean;
  offlineSince?: number;
}

// ---------------------------------------------------------------------------
// Guided setup (§3, §8)
// ---------------------------------------------------------------------------

export type FactorySetupStepId = "track" | "workflow" | "dry-run" | "authority" | "first-work";
export type FactorySetupStepState = "done" | "current" | "todo" | "attention";

export interface FactorySetupStep {
  id: FactorySetupStepId;
  state: FactorySetupStepState;
  doneSummary?: string;
  attentionReason?: string;
}

export interface FactorySetupProgress {
  projectKey: string;
  steps: FactorySetupStep[];
  /** 0..4, derived from real state — never stored as checkboxes. */
  doneCount: number;
  /** Profile/window state; automatically cleared on any regression. */
  dismissedAt?: number;
}

export interface FactorySetupProgressInput {
  projectKey: string;
  tracked: boolean;
  firstReadSucceeded: boolean;
  firstReadError?: string;
  trackSummary?: string;
  workflowConfigured: boolean;
  workflowSummary?: string;
  enabledIntakeCount: number;
  workflowSavedAt?: number;
  workflowAttentionReason?: string;
  planComputedAt?: number;
  planReviewedAt?: number;
  dryRunSummary?: string;
  autopilotMode: FactoryAutopilotMode;
  authoritySummary?: string;
  authoritySaved?: boolean;
  localOnly?: boolean;
  firstWorkStarted?: boolean;
  remoteOnly?: boolean;
  dismissedAt?: number;
  previousDoneCount?: number;
}

export interface FactorySetupReceiptIntakeItem {
  id: string;
  label: string;
  state: "ready" | "missing";
  count?: number;
  reason?: string;
}

export interface FactorySetupReceipt {
  projectKey: string;
  repo: string;
  status: "ok" | "reading" | "failed";
  firstReadAt: number;
  checkout: {
    path: string;
    branch: string;
    worktree: "clean" | { changes: number };
  };
  owner: FactoryHostRef;
  /** Checkout lives on a peer; steps 2–4 save policy to that owner. */
  remote: boolean;
  localOnly?: boolean;
  policy: {
    source: "defaults" | "factory-md";
    label: string;
    detail: string;
  };
  intake: FactorySetupReceiptIntakeItem[];
  found: {
    openPrs: number;
    prePrThreads: number;
    waitingOnYou: number;
  };
  next: {
    stepId: FactorySetupStepId;
    label: string;
    detail: string;
  };
  failure?: {
    code: FactoryFailureCode;
    reason: string;
  };
  diagnostics?: FactoryDiagnostics;
}

// ---------------------------------------------------------------------------
// Authority summary & landing gates (§4, §8)
// ---------------------------------------------------------------------------

export type FactoryAuthorityCapability = "owner" | "mode" | "loop" | "peers" | "refinery" | "land" | "open_pr";
export type FactoryAuthorityHealth = "ok" | "paused" | "stale" | "fail";

export interface FactoryAuthorityRow {
  id: FactoryAuthorityCapability;
  label: string;
  value: string;
  owner?: FactoryHostRef;
  health: FactoryAuthorityHealth;
  note: string;
  /** At most one primary/inline action per capability row. */
  action?: { id: string; label: string };
}

export interface FactoryAuthoritySummary {
  projectKey: string;
  remoteOnly?: { ownerHostId: string; ownerLabel: string; ownerOnline: boolean; offlineSince?: number };
  rows: FactoryAuthorityRow[];
  grants: FactoryAuthorityGrant[];
  observedAt: number;
}

export interface FactoryAuthorityGrant {
  id: "read" | "start" | "maintain" | "plan" | "open-pr" | "land";
  capability: string;
  answer: string;
  source: string;
}

export type FactoryGateState = "on" | "human" | "paused" | "off";

export interface FactoryLandingGate {
  id: "checks" | "review" | "merge";
  label: string;
  value: string;
  detail: string;
  source: string;
  state: FactoryGateState;
  autonomousMerge?: "none" | "on" | "paused";
  badge?: string;
}

// ---------------------------------------------------------------------------
// Dry-run plan (§4.3, §4.4, §8)
// ---------------------------------------------------------------------------

export type FactoryDryRunDecision = "dispatch" | "hold" | "blocked";
export type FactoryDryRunSourceKind = "github" | "github-ci" | "linear" | "jira" | "todo";

export interface FactoryDryRunPlanRow {
  key: string;
  /** 1-based dispatch order; null unless decision === "dispatch". */
  order: number | null;
  source: FactoryDryRunSourceKind;
  ref: string;
  title: string;
  /** Optional external tracker or CI run URL for opening in Linear, Jira, or GitHub. */
  externalUrl?: string;
  decision: FactoryDryRunDecision;
  runsOn?: string;
  stopsAt?: string;
  why: string;
  dispatchHold?: FactoryDeliveryLoopDispatchHold;
  attempt?: { n: number; previous: string };
}

export interface FactoryDryRunCoverageItem {
  sourceId: string;
  label: string;
  state: "ok" | "missing" | "failed";
  count?: number;
  reason?: string;
}

export interface FactoryDryRunPlan {
  projectKey: string;
  computedAt: number;
  sourceCount: number;
  localOnly?: boolean;
  changedSinceLast?: string;
  wip: { cap: number; inFlight: number; afterDispatch: number };
  rows: FactoryDryRunPlanRow[];
  coverage: FactoryDryRunCoverageItem[];
}

// ---------------------------------------------------------------------------
// Read health & stale row preservation (§5, §8)
// ---------------------------------------------------------------------------

export type FactoryReadSourceId = "inventory" | "local-items" | "delivery-loop" | "fleet" | "policy" | string;

export interface FactoryReadSourceStatus {
  id: FactoryReadSourceId;
  label: string;
  scopeLabel: string;
  ok: boolean;
  lastSuccessAt?: number;
  lastAttemptAt: number;
  /** First consecutive failure timestamp, used for the 5m Stuck threshold. */
  failingSince?: number;
  /** Popover detail only — never placed in headlines or toasts. */
  error?: string;
}

export interface FactoryReadHealth {
  sources: FactoryReadSourceStatus[];
}

export type FactoryReadHealthState = "ok" | "refreshing" | "partial" | "offline";

export interface FactoryReadHealthAggregate {
  state: FactoryReadHealthState;
  failedCount: number;
  oldestStaleAt?: number;
  /** Oldest `lastSuccessAt` strictly among failing sources that previously succeeded. */
  oldestFailedSuccessAt?: number;
  latestSuccessAt?: number;
  /** True only when state === "ok" (every read in scope succeeded). */
  canShowUpdated: boolean;
}

export interface FactoryPreservedRowsState<T> {
  rows: readonly T[];
  stale: boolean;
  lastSuccessAt?: number;
  lastAttemptAt?: number;
  error?: string;
}

export type FactoryReadOutcome<T> =
  | { ok: true; rows: readonly T[]; observedAt: number }
  | { ok: false; error: string; attemptedAt: number };

// ---------------------------------------------------------------------------
// Action receipts, failures, diagnostics, attempts (§6, §8)
// ---------------------------------------------------------------------------

export type FactoryActionReceiptState = "requested" | "accepted" | "slow" | "failed" | "materialized";

export type FactoryFailureCode =
  | "timeout"
  | "transient"
  | "dirty_worktree"
  | "owner_offline"
  | "read_failed"
  | "ci_failed";

export interface FactoryDiagnostics {
  code: FactoryFailureCode;
  /** Owner-redacted, timestamp-first lines. */
  lines: string[];
  logRef?: string;
}

export interface FactoryActionReceipt {
  /** Unique per attempt (idempotency key). */
  id: string;
  /** Stable across retries of the same action on the same item. */
  actionKey: string;
  /** Single-use operator consent must be obtained again at the current revision. */
  retryPolicy?: "review_evidence";
  /** 1-based attempt number. */
  attempt: number;
  verb: string;
  itemTitle: string;
  itemId?: string;
  ownerLabel?: string;
  state: FactoryActionReceiptState;
  failedAt?: 0 | 1 | 2;
  failure?: {
    code: FactoryFailureCode;
    reason: string;
    createdNothing: boolean;
  };
  diagnostics?: FactoryDiagnostics;
  message?: string;
  result?: {
    label: string;
    itemId?: string;
  };
  replaces?: {
    attempt: number;
    summary: string;
  };
  requestedAt: number;
  updatedAt: number;
}

export interface FactoryItemAttempt {
  actionKey: string;
  attempt: number;
  at: number;
  state: "done" | "failed";
  summary: string;
  result?: { label: string; itemId?: string };
  diagnostics?: FactoryDiagnostics;
}

export interface FactoryFailureActionSpec {
  primary: { id: string; label: string; icon?: "refresh" | "plug" | "thread" | "play" };
  secondary?: { id: string; label: string };
  diagnosticsOpenByDefault: boolean;
  retryingIsSafe: boolean;
}

// ---------------------------------------------------------------------------
// Fleet health & Stuck problems (§7, §8)
// ---------------------------------------------------------------------------

export type FactoryWorkerState = "working" | "stale" | "stuck";

export interface FactoryFleetWorker {
  id: string;
  itemTitle: string;
  itemRef: string;
  step: string;
  host: FactoryHostRef;
  state: FactoryWorkerState;
  lastProgressAt: number;
  subjectItemId?: string;
  events?: Array<{ at: number; text: string }>;
  diagnostics?: FactoryDiagnostics;
}

export interface FactoryFleetRefineryStatus {
  state: "active" | "paused" | "offline" | "none";
  host?: FactoryHostRef;
  note?: string;
  repoLabel?: string;
  epoch?: number;
  events?: Array<{ at: number; text: string }>;
  diagnostics?: FactoryDiagnostics;
}

export interface FactoryFleetHealth {
  workers: FactoryFleetWorker[];
  refinery: FactoryFleetRefineryStatus;
  /** Always equals FactoryProblem[].length in scope. */
  needRecovery: number;
  observedAt: number;
}

export type FactoryProblemKind = "offline" | "stalled" | "blocked" | "read";

export interface FactoryProblem {
  /** Stable key: `${kind}:${subjectId}`. */
  key: string;
  kind: FactoryProblemKind;
  title: string;
  owner: FactoryHostRef;
  reason: string;
  since: number;
  action: { id: string; label: string };
  secondary?: { id: string; label: string };
  subjectItemId?: string;
  code: FactoryFailureCode;
  events: Array<{ at: number; text: string }>;
  diagnostics?: FactoryDiagnostics;
}

// ---------------------------------------------------------------------------
// Formatting helpers
// ---------------------------------------------------------------------------

export function formatFactoryClockTime(timestampMs: number): string {
  const date = new Date(timestampMs);
  if (Number.isNaN(date.getTime())) return "--:--";
  const hours = String(date.getHours()).padStart(2, "0");
  const minutes = String(date.getMinutes()).padStart(2, "0");
  return `${hours}:${minutes}`;
}

export function formatFactoryAgeCompact(timestampMs: number, now: number): string {
  const deltaMs = Math.max(0, now - timestampMs);
  const seconds = Math.floor(deltaMs / 1_000);
  if (seconds < 60) return `${Math.max(1, seconds)}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h`;
  const days = Math.floor(hours / 24);
  return `${days}d`;
}

// ---------------------------------------------------------------------------
// 1. Setup progress derivation (§3.2, §3.3, §3.4)
// ---------------------------------------------------------------------------

export function deriveFactorySetupProgress(input: FactorySetupProgressInput): FactorySetupProgress {
  const step1Done = input.tracked && input.firstReadSucceeded && !input.firstReadError;
  const step1Attention = input.tracked && Boolean(input.firstReadError);

  const step2Done = input.workflowConfigured && (input.localOnly || input.enabledIntakeCount >= 1) && !input.workflowAttentionReason;
  const step2Attention = Boolean(input.workflowAttentionReason);

  const step3Done = Boolean(
    step2Done
    && input.planReviewedAt !== undefined
    && input.planComputedAt !== undefined
    && (input.workflowSavedAt === undefined || input.planReviewedAt >= input.workflowSavedAt),
  );

  const step4Done = input.authoritySaved || input.autopilotMode !== "off";
  const firstWorkStarted = Boolean(!input.remoteOnly && step1Done && input.firstWorkStarted);

  const raw: Array<{
    id: FactorySetupStepId;
    done: boolean;
    attention?: string;
    doneSummary?: string;
  }> = [
    {
      id: "track",
      done: step1Done,
      attention: step1Attention ? input.firstReadError : undefined,
      doneSummary: input.trackSummary,
    },
    {
      id: "workflow",
      done: step2Done,
      attention: step2Attention ? input.workflowAttentionReason : undefined,
      doneSummary: input.workflowSummary,
    },
    {
      id: "dry-run",
      done: step3Done,
      doneSummary: input.dryRunSummary,
    },
    {
      id: "authority",
      done: step4Done,
      doneSummary: input.authoritySummary,
    },
    ...(!input.remoteOnly ? [{
      id: "first-work" as const,
      done: firstWorkStarted,
      doneSummary: "First work started",
    }] : []),
  ];

  let assignedCurrent = false;
  const steps: FactorySetupStep[] = raw.map((entry) => {
    if (entry.attention && !firstWorkStarted) {
      return {
        id: entry.id,
        state: "attention",
        attentionReason: entry.attention,
      };
    }
    if (entry.done || firstWorkStarted) {
      return {
        id: entry.id,
        state: "done",
        ...(entry.doneSummary ? { doneSummary: entry.doneSummary } : {}),
      };
    }
    if (!assignedCurrent) {
      assignedCurrent = true;
      return { id: entry.id, state: "current" };
    }
    return { id: entry.id, state: "todo" };
  });

  const doneCount = steps.filter((s) => s.state === "done").length;
  const hasAttention = steps.some((s) => s.state === "attention");
  const regressed = hasAttention
    || (input.previousDoneCount !== undefined && doneCount < input.previousDoneCount);

  return {
    projectKey: input.projectKey,
    steps,
    doneCount,
    ...(input.dismissedAt !== undefined && !regressed && doneCount < steps.length
      ? { dismissedAt: input.dismissedAt }
      : {}),
  };
}

// ---------------------------------------------------------------------------
// 2. Setup receipt derivation (§3.7)
// ---------------------------------------------------------------------------

export interface FactorySetupReceiptInput {
  projectKey: string;
  repo: string;
  status: "ok" | "reading" | "failed";
  firstReadAt: number;
  checkoutPath: string;
  branch: string;
  dirtyCount?: number;
  owner: FactoryHostRef;
  remote: boolean;
  localOnly?: boolean;
  policySource: "defaults" | "factory-md";
  policySummaryText?: string;
  intake: readonly FactorySetupReceiptIntakeItem[];
  openPrs: number;
  prePrThreads: number;
  waitingOnYou: number;
  nextStepId?: FactorySetupStepId;
  failure?: { code: FactoryFailureCode; reason: string };
  diagnostics?: FactoryDiagnostics;
}

export function deriveFactorySetupReceipt(input: FactorySetupReceiptInput): FactorySetupReceipt {
  // Ready sources always appear before missing sources (§3.7).
  const readyIntake = input.intake.filter((s) => s.state === "ready");
  const missingIntake = input.intake.filter((s) => s.state !== "ready");
  const orderedIntake = [...readyIntake, ...missingIntake];

  const policy = input.policySource === "factory-md"
    ? {
      source: "factory-md" as const,
      label: input.remote ? `FACTORY.md on ${input.owner.label}` : "FACTORY.md in repo",
      detail: input.policySummaryText || "PR Early, managed review, landing by you.",
    }
    : {
      source: "defaults" as const,
      label: "Built-in defaults",
      detail: input.policySummaryText || "No FACTORY.md in the repo. PR Early, managed review, landing by you.",
    };

  const nextStepId: FactorySetupStepId = input.nextStepId ?? "workflow";
  const nextLabel = nextStepId === "workflow"
    ? "Choose workflow and intake"
    : nextStepId === "dry-run"
      ? "Review a dry-run plan"
      : nextStepId === "authority"
        ? "Enable scoped authority"
        : "Track repo";
  const nextDetail = input.remote
    ? (input.policySource === "factory-md"
      ? `Step 2 · pre-filled from FACTORY.md · saved to ${input.owner.label}, where the work runs`
      : `Step 2 · saved to ${input.owner.label}, where the work runs`)
    : "Step 2 · about 1 minute";

  const dirtyCount = input.dirtyCount ?? 0;

  return {
    projectKey: input.projectKey,
    repo: input.repo,
    status: input.status,
    firstReadAt: input.firstReadAt,
    checkout: {
      path: input.checkoutPath,
      branch: input.branch || "main",
      worktree: dirtyCount > 0 ? { changes: dirtyCount } : "clean",
    },
    owner: input.owner,
    remote: input.remote,
    ...(input.localOnly ? { localOnly: true } : {}),
    policy,
    intake: orderedIntake,
    found: {
      openPrs: Math.max(0, input.openPrs),
      prePrThreads: Math.max(0, input.prePrThreads),
      waitingOnYou: Math.max(0, input.waitingOnYou),
    },
    next: {
      stepId: nextStepId,
      label: nextLabel,
      detail: nextDetail,
    },
    ...(input.failure ? { failure: input.failure } : {}),
    ...(input.diagnostics ? { diagnostics: input.diagnostics } : {}),
  };
}

// ---------------------------------------------------------------------------
// 3. Canonical Refinery descriptor & Authority summary (§4.1, §4.2)
// ---------------------------------------------------------------------------

export interface FactoryRefineryDescriptor {
  enabled: boolean;
  state: "none" | "active" | "paused" | "offline";
  owner: FactoryHostRef;
  hostLabel: string;
  online: boolean;
  healthy: boolean;
  epoch?: number;
  mode?: "pinned" | "auto";
}

/**
 * Single source of truth for Refinery status shared across Authority Summary
 * (`refinery` and `land` rows), Landing Gates (`merge`), and Fleet Health (`refinery`).
 */
export function resolveFactoryRefineryDescriptor(
  federationPolicy: FactoryFederationRepositoryPolicySummary | undefined,
  fallbackOwner: FactoryHostRef,
): FactoryRefineryDescriptor {
  const assignment = federationPolicy?.assignment;
  const authority = federationPolicy?.authority;
  const disabled = !assignment || assignment.mode === "disabled" || authority?.role === "disabled";
  if (disabled || !assignment) {
    return {
      enabled: false,
      state: "none",
      owner: fallbackOwner,
      hostLabel: fallbackOwner.label,
      online: fallbackOwner.online,
      healthy: false,
    };
  }
  const targetHostId = assignment.hostInstanceId ?? authority?.activeHostInstanceId;
  const refHostEntry = federationPolicy?.hosts.find((h) => h.instanceId === targetHostId);
  const hostOnline = refHostEntry
    ? (refHostEntry.isLocal || refHostEntry.status === "connected")
    : (authority?.reason !== "peer_offline_in_auto" && authority?.reason !== "local_ineligible" && fallbackOwner.online);
  const owner: FactoryHostRef = refHostEntry
    ? {
      hostId: refHostEntry.instanceId,
      label: refHostEntry.instanceLabel,
      local: refHostEntry.isLocal,
      online: hostOnline,
    }
    : {
      ...fallbackOwner,
      ...(assignment.hostLabel ? { label: assignment.hostLabel } : {}),
      online: hostOnline,
    };
  const hostLabel = assignment.hostLabel ?? authority?.activeHostLabel ?? owner.label;
  const healthy = Boolean(
    owner.online
    && (
      authority?.authorized
      || authority?.role === "primary"
      || authority?.reason === "pinned_remote"
      || authority?.reason === "elected_remote"
    ),
  );
  const state: FactoryRefineryDescriptor["state"] = !owner.online
    ? "offline"
    : healthy
      ? "active"
      : "paused";
  return {
    enabled: true,
    state,
    owner,
    hostLabel,
    online: owner.online,
    healthy,
    epoch: assignment.epoch,
    mode: assignment.mode === "pinned" ? "pinned" : "auto",
  };
}

export interface FactoryAuthoritySummaryInput {
  projectKey: string;
  localHost: FactoryHostRef;
  remoteOwner?: FactoryHostRef;
  autopilotMode: FactoryAutopilotMode;
  openPrAuthority?: FactoryOpenPrAuthority;
  deliveryLoop?: {
    enrolled: boolean;
    live: boolean;
    wipCap: number;
    stale?: boolean;
    lastEvaluatedAt?: number;
  };
  federationPolicy?: FactoryFederationRepositoryPolicySummary;
  now: number;
}

const MODE_DISPLAY: Record<FactoryAutopilotMode, string> = {
  off: "Off",
  observe: "Observe",
  semi_auto: "Semi-auto",
  enforce: "Enforce",
};

export interface FactoryAuthorityControls {
  live: boolean;
  wipCap: number;
  autopilotMode: FactoryAutopilotMode;
  openPrAuthority?: FactoryOpenPrAuthority;
}

export function formatFactoryAuthoritySaveLabel(controls: FactoryAuthorityControls): string {
  const pr = controls.openPrAuthority === "auto_ready" ? "opens ready PRs"
    : controls.openPrAuthority === "auto_draft" ? "opens draft PRs"
    : controls.openPrAuthority === "ask" ? "asks before PRs" : "local delivery";
  return `Save: ${controls.live ? "Live" : "Paused"}, ${controls.wipCap} at a time, ${pr} · Autopilot ${MODE_DISPLAY[controls.autopilotMode]}`;
}

export function deriveFactoryAuthorityGrants(controls: FactoryAuthorityControls): FactoryAuthorityGrant[] {
  const loop = `Delivery loop · ${controls.live ? "Live" : "Paused"}`;
  const pr = controls.openPrAuthority;
  return [
    { id: "read", capability: "Read PRs, checks and intake", answer: "Yes, every 5 minutes", source: "Always on" },
    { id: "start", capability: "Start ready items", answer: controls.live ? `Up to ${controls.wipCap} at a time` : "No", source: loop },
    { id: "maintain", capability: "Fix CI, rebase and settle review in started items",
      answer: controls.live ? "Yes, in the item's thread" : "No", source: loop },
    { id: "plan", capability: "Plan and suggest across the backlog", answer: controls.autopilotMode === "off" ? "No" : "Yes",
      source: `Autopilot · ${MODE_DISPLAY[controls.autopilotMode]}` },
    { id: "open-pr", capability: "Open a pull request", answer: pr === "auto_ready" ? "Yes, ready for review"
      : pr === "auto_draft" ? "Yes, as a draft" : pr === "ask" ? "Asks you first" : "Unavailable",
      source: pr ? "Open PR authority" : "Local delivery" },
    { id: "land", capability: "Land or merge", answer: "Always you", source: "Fixed" },
  ];
}

export function deriveFactoryAuthoritySummary(input: FactoryAuthoritySummaryInput): FactoryAuthoritySummary {
  const rows: FactoryAuthorityRow[] = [];
  const remoteOnly = input.remoteOwner;
  const actingOwner = remoteOnly ?? input.localHost;
  const peerHosts = (input.federationPolicy?.hosts ?? []).filter((host) => !host.isLocal && host.hasCheckout);
  const activePeer = remoteOnly
    ? peerHosts.find((host) => host.instanceId === remoteOnly.hostId)
    : peerHosts.find((host) => host.effectiveMode === "semi_auto" || host.effectiveMode === "enforce");
  const perMachine = remoteOnly && !activePeer && peerHosts.length > 1;
  const unresolved = remoteOnly && !activePeer?.effectiveMode;
  const unresolvedLabel = perMachine ? "Varies by machine" : "Unknown";

  if (remoteOnly) {
    rows.push({
      id: "owner",
      label: "Checkout owner",
      value: remoteOnly.label,
      owner: remoteOnly,
      health: remoteOnly.online ? "ok" : "fail",
      note: perMachine ? "Each machine runs its own threads." : `This machine views this repo only. Steps run on ${remoteOnly.label}.`,
      action: remoteOnly.online ? undefined : { id: "reconnect_owner", label: "Reconnect" },
    });
  }

  if (!remoteOnly) {
    const modeNote = input.autopilotMode === "off"
      ? "Autopilot shows status."
      : input.autopilotMode === "observe"
        ? "Autopilot reads and suggests."
        : "Runs authorized steps in Factory worktrees.";
    rows.push({
      id: "mode",
      label: "Autopilot",
      value: MODE_DISPLAY[input.autopilotMode],
      owner: input.localHost,
      health: "ok",
      note: modeNote,
    });
  } else if (unresolved) {
    rows.push({
      id: "mode", label: "Autopilot", value: unresolvedLabel, health: perMachine ? "ok" : "stale",
      note: "Check each checkout in Peers.",
    });
  } else {
    const peerOnline = remoteOnly.online;
    const peerMode = activePeer?.effectiveMode ?? input.autopilotMode;
    rows.push({
      id: "mode",
      label: "Semi-auto",
      value: peerMode === "semi_auto" || peerMode === "enforce"
        ? `On (${remoteOnly.label})`
        : MODE_DISPLAY[peerMode],
      owner: remoteOnly,
      health: peerOnline ? "ok" : "paused",
      note: peerOnline
        ? `Runs the next step on ${remoteOnly.label}.`
        : `Paused while ${remoteOnly.label} is offline. Resumes on reconnect.`,
    });
  }

  if (input.openPrAuthority) {
    rows.push({ id: "open_pr", label: "Open PR", value: FACTORY_OPEN_PR_AUTHORITY_LABELS[input.openPrAuthority],
      owner: actingOwner, health: "ok", note: "Automatic opening runs in Semi-auto." });
  }

  // Delivery loop row
  const loop = input.deliveryLoop;
  const loopOwnerOnline = actingOwner.online;
  const loopValue = !loop || !loop.enrolled
    ? "Off"
    : `${loop.live ? "Live" : "Dry run"} · WIP ${loop.wipCap}`;
  const loopHealth: FactoryAuthorityHealth = !loopOwnerOnline
    ? "stale"
    : loop?.stale
      ? "stale"
      : "ok";
  const loopNote = !loopOwnerOnline
    ? (loop?.lastEvaluatedAt
      ? `Last plan ${formatFactoryAgeCompact(loop.lastEvaluatedAt, input.now)} ago, before the disconnect.`
      : `Paused while ${actingOwner.label} is offline.`)
    : !loop || !loop.enrolled
      ? "Enroll in Backlog to preview or dispatch queued work."
      : loop.live
        ? `Dispatches ready items up to ${loop.wipCap} in flight.`
        : "Plans what would dispatch without starting threads.";

  rows.push({
    id: "loop",
    label: "Delivery loop",
    value: loopValue,
    owner: actingOwner,
    health: loopHealth,
    note: loopNote,
    action: { id: "review_plan", label: "Review plan" },
  });

  // Optional peer semi-auto row when checkout is local AND a peer also runs semi-auto
  if (!remoteOnly && activePeer && (activePeer.effectiveMode === "semi_auto" || activePeer.effectiveMode === "enforce")) {
    const peerOnline = activePeer.status === "connected";
    const peerRef: FactoryHostRef = {
      hostId: activePeer.instanceId,
      label: activePeer.instanceLabel,
      local: false,
      online: peerOnline,
    };
    rows.push({
      id: "peers",
      label: "Semi-auto (peer)",
      value: `On (${activePeer.instanceLabel})`,
      owner: peerRef,
      health: peerOnline ? "ok" : "paused",
      note: peerOnline
        ? `${activePeer.instanceLabel} runs steps for its checkout.`
        : `Paused while ${activePeer.instanceLabel} is offline. Resumes on reconnect.`,
    });
  }

  // Refinery row (single source of truth via resolveFactoryRefineryDescriptor)
  const assignment = input.federationPolicy?.assignment;
  const authority = input.federationPolicy?.authority;
  const refineryDesc = resolveFactoryRefineryDescriptor(input.federationPolicy, actingOwner);
  if (refineryDesc.enabled && assignment) {
    const refModeLabel = assignment.mode === "pinned"
      ? `Pinned · ${authority?.role === "standby" ? "Standby " : ""}epoch ${assignment.epoch}`
      : `Auto · epoch ${assignment.epoch}`;

    rows.push({
      id: "refinery",
      label: "Refinery",
      value: refModeLabel,
      owner: refineryDesc.owner,
      health: refineryDesc.healthy ? "ok" : "paused",
      note: refineryDesc.healthy
        ? `Coordinates repository delivery on ${refineryDesc.owner.label}.`
        : "Repository delivery is waiting for the Refinery.",
      action: !refineryDesc.owner.local
        ? { id: "move_refinery_local", label: "Move to this Mac" }
        : undefined,
    });
  } else {
    rows.push({
      id: "refinery",
      label: "Refinery",
      value: "Off",
      owner: actingOwner,
      health: "ok",
      note: "No host is assigned to coordinate repository delivery.",
    });
  }

  // Landing row
  rows.push({
    id: "land",
    label: "Landing",
    value: "Always you",
    owner: input.localHost,
    health: "ok",
    note: "You land the change after checks and review.",
  });

  return {
    projectKey: input.projectKey,
    ...(remoteOnly
      ? {
        remoteOnly: {
          ownerHostId: remoteOnly.hostId,
          ownerLabel: remoteOnly.label,
          ownerOnline: remoteOnly.online,
          ...(remoteOnly.offlineSince !== undefined ? { offlineSince: remoteOnly.offlineSince } : {}),
        },
      }
      : {}),
    rows,
    grants: deriveFactoryAuthorityGrants({
      live: Boolean(loop?.enrolled && loop.live),
      wipCap: loop?.wipCap ?? 2,
      autopilotMode: remoteOnly ? activePeer?.effectiveMode ?? input.autopilotMode : input.autopilotMode,
      openPrAuthority: input.openPrAuthority,
    }).map((grant) => unresolved && grant.id === "plan"
      ? { ...grant, answer: unresolvedLabel, source: "Peers" }
      : grant),
    observedAt: input.now,
  };
}

// ---------------------------------------------------------------------------
// 4. Landing gates derivation (§4.6)
// ---------------------------------------------------------------------------

export interface FactoryLandingGatesInput {
  requiredCheckCount?: number;
  defaultBranch?: string;
  managedReviewEnabled: boolean;
  requiredHumanApprovals: number;
  policySource: "defaults" | "factory-md";
  refinery?: {
    enabled: boolean;
    hostLabel?: string;
    online?: boolean;
  };
}

export function deriveFactoryLandingGates(input: FactoryLandingGatesInput): FactoryLandingGate[] {
  const branch = input.defaultBranch || "main";
  const checkCount = input.requiredCheckCount;
  const checksGate: FactoryLandingGate = {
    id: "checks",
    label: "Checks",
    value: checkCount === 0 ? "Optional CI" : "Required CI",
    detail: checkCount !== undefined && checkCount > 0
      ? `${checkCount} ${checkCount === 1 ? "check" : "checks"} · branch protection on ${branch}`
      : `Branch protection on ${branch}`,
    source: "GitHub",
    state: checkCount === 0 ? "off" : "on",
  };

  const reviewSource = input.policySource === "factory-md" ? "FACTORY.md" : "Built-in defaults";
  const approvals = Math.max(0, input.requiredHumanApprovals);
  const reviewValue = input.managedReviewEnabled
    ? (approvals > 0
      ? `Managed review + ${approvals} ${approvals === 1 ? "approval" : "approvals"}`
      : "Managed review")
    : (approvals > 0
      ? `${approvals} human ${approvals === 1 ? "approval" : "approvals"}`
      : "No review required");
  const reviewDetail = input.managedReviewEnabled
    ? (approvals > 0 ? "Factory review, then a human approval" : "No GitHub approval required")
    : (approvals > 0 ? "GitHub review required before merge" : "Configure review gates in Autopilot");

  const reviewGate: FactoryLandingGate = {
    id: "review",
    label: "Review",
    value: reviewValue,
    detail: reviewDetail,
    source: reviewSource,
    state: input.managedReviewEnabled || approvals > 0 ? "on" : "off",
  };

  const mergeGate: FactoryLandingGate = {
    id: "merge",
    label: "Merge",
    value: "You only",
    detail: "You land the change after checks and review.",
    source: reviewSource,
    state: "human",
    autonomousMerge: "none",
    badge: "No autonomous merge",
  };

  return [checksGate, reviewGate, mergeGate];
}

// ---------------------------------------------------------------------------
// 5. Dry-run plan derivation (§4.3, §4.4)
// ---------------------------------------------------------------------------

export interface FactoryDryRunPlanInput {
  localOnly?: boolean;
  projectKey: string;
  snapshot?: FactoryDeliveryLoopSnapshot;
  ownerLabel: string;
  humanGateLabel?: string;
  wipCap?: number;
  attemptsByItemKey?: Readonly<Record<string, readonly FactoryItemAttempt[] | undefined>>;
  readHealthBySource?: Readonly<Record<string, FactoryReadSourceStatus | undefined>>;
  previousPlanKeys?: ReadonlySet<string>;
  now: number;
}

const DISPATCH_ACTIONS = new Set<FactoryDeliveryLoopPlannedAction["action"]>([
  "dispatch_implement",
  "dispatch_ci_fix",
  "dispatch_review_fix",
  "dispatch_merge_queue_fix",
  "dispatch_review",
  "dispatch_preflight",
  "dispatch_triage",
]);

function mapIssueSource(issue: FactoryDeliveryLoopIssueInput): FactoryDryRunSourceKind {
  if (issue.kind === "red_main" || issue.redMain) return "github-ci";
  if (issue.source === "local_todo" || issue.source === "local_brief" || issue.kind === "todo" || issue.kind === "brief") {
    return "todo";
  }
  if (issue.source === "github" || /^#\d+$/.test(issue.key)) return "github";
  if (issue.source === "atlassian") return "jira";
  return "linear";
}

function formatIssueRef(issue: FactoryDeliveryLoopIssueInput): string {
  const kind = mapIssueSource(issue);
  if (kind === "github-ci") return `GitHub CI · ${issue.redMain?.workflowName || issue.key}`;
  if (kind === "todo") return "To-do";
  if (kind === "github") return `Issue ${issue.key}`;
  if (kind === "jira") return `Jira ${issue.key}`;
  return `Linear ${issue.key}`;
}

export function deriveFactoryDryRunPlan(input: FactoryDryRunPlanInput): FactoryDryRunPlan {
  const snapshot = input.snapshot;
  const now = input.now;
  const humanGate = input.humanGateLabel || "Human Review";

  // Jira appears only on a machine with an Atlassian Rovo MCP connection.
  const atlassianConfigured = snapshot?.availableTrackers?.atlassian ?? snapshot?.atlassianConnected ?? false;
  const enabledTrackers: FactoryTrackerKind[] = snapshot?.config.enabledTrackers?.length
    ? snapshot.config.enabledTrackers
    : (["local", "github",
      ...(snapshot?.linearConnected ? ["linear" as const] : []),
      ...(atlassianConfigured ? ["atlassian" as const] : [])]);
  const redMainEnabled = snapshot?.config.redMainEnabled ?? true;

  // Build coverage — EVERY in-scope intake source appears exactly once (§4.3).
  const issueCounts = {
    local: 0,
    github: 0,
    "github-ci": 0,
    linear: 0,
    atlassian: 0,
  };
  for (const issue of snapshot?.issues ?? []) {
    if (issue.state === "done") continue;
    const kind = mapIssueSource(issue);
    if (kind === "todo") issueCounts.local += 1;
    else if (kind === "github-ci") issueCounts["github-ci"] += 1;
    else if (kind === "linear") issueCounts.linear += 1;
    else if (kind === "jira") issueCounts.atlassian += 1;
    else issueCounts.github += 1;
  }

  const coverage: FactoryDryRunCoverageItem[] = [];
  const checkCoverageSource = (
    sourceId: string,
    label: string,
    connected: boolean,
    enabled: boolean,
    count: number,
  ) => {
    const health = input.readHealthBySource?.[sourceId];
    if (health && !health.ok) {
      coverage.push({
        sourceId,
        label,
        state: "failed",
        reason: health.lastSuccessAt
          ? `read failed · showing ${formatFactoryClockTime(health.lastSuccessAt)}`
          : "read failed",
      });
      return;
    }
    if (!connected) {
      coverage.push({
        sourceId,
        label,
        state: "missing",
        reason: "not connected · not planned",
      });
      return;
    }
    if (!enabled) {
      coverage.push({
        sourceId,
        label,
        state: "missing",
        reason: "turned off · not planned",
      });
      return;
    }
    coverage.push({
      sourceId,
      label,
      state: "ok",
      count,
    });
  };

  checkCoverageSource("local", "To-dos", snapshot?.availableTrackers?.local ?? true, enabledTrackers.includes("local"), issueCounts.local);
  checkCoverageSource("github", "GitHub Issues", snapshot?.githubConnected ?? snapshot?.availableTrackers?.github ?? true, enabledTrackers.includes("github"), issueCounts.github);
  checkCoverageSource("linear", "Linear", Boolean(snapshot?.linearConnected), enabledTrackers.includes("linear"), issueCounts.linear);
  if (atlassianConfigured) {
    if (snapshot?.atlassianReadFailed) {
      coverage.push({ sourceId: "atlassian", label: "Jira", state: "failed", reason: "read failed" });
    } else {
      checkCoverageSource("atlassian", "Jira", true, enabledTrackers.includes("atlassian"), issueCounts.atlassian);
    }
  }
  checkCoverageSource("github-ci", "Red main CI", snapshot?.githubConnected ?? true, enabledTrackers.includes("github") && redMainEnabled, issueCounts["github-ci"]);

  if (!snapshot) {
    return {
      projectKey: input.projectKey,
      computedAt: now,
      sourceCount: 0,
      wip: { cap: 2, inFlight: 0, afterDispatch: 0 },
      rows: [],
      localOnly: input.localOnly,
      coverage: input.localOnly ? [] : coverage,
    };
  }

  const actionByIssueId = new Map<string, FactoryDeliveryLoopPlannedAction>();
  for (const action of snapshot.lastTick?.actions ?? []) {
    actionByIssueId.set(action.issueId, action);
  }

  const openIssues = snapshot.issues.filter((i) => i.state !== "done");
  const inFlightCount = openIssues.filter(
    (i) => (i.state === "in_progress" || i.liveTask?.status === "running")
      && !snapshot.dispatchHoldsByIssueId?.[i.id],
  ).length;
  const wipCap = Math.max(1, input.wipCap ?? snapshot.config.caps.perTick.implement ?? 2);

  const dispatchRows: FactoryDryRunPlanRow[] = [];
  const holdRows: FactoryDryRunPlanRow[] = [];
  const blockedRows: FactoryDryRunPlanRow[] = [];

  for (const issue of openIssues) {
    const planned = actionByIssueId.get(issue.id);
    const dispatchHold = snapshot.dispatchHoldsByIssueId?.[issue.id]
      ?? (snapshot.dispatchHoldsByIssueId ? undefined : planned?.dispatchHold);
    if (!dispatchHold && (issue.state === "in_progress" || issue.liveTask?.status === "running")) continue;
    const source = mapIssueSource(issue);
    const ref = formatIssueRef(issue);
    const externalUrl = issue.externalUrl ?? issue.redMain?.url;
    if (dispatchHold) {
      holdRows.push({
        key: issue.id, order: null, source, ref, title: issue.title,
        ...(externalUrl ? { externalUrl } : {}),
        decision: "hold", why: dispatchHold.reason, dispatchHold,
      });
      continue;
    }
    const attempts = input.attemptsByItemKey?.[issue.id] ?? input.attemptsByItemKey?.[issue.key];
    let lastFailed: FactoryItemAttempt | undefined;
    let maxAttempt = 0;
    if (attempts) {
      for (const entry of attempts) {
        if (entry.attempt > maxAttempt) maxAttempt = entry.attempt;
        if (entry.state === "failed") lastFailed = entry;
      }
    }
    const attemptInfo = lastFailed
      ? {
        n: Math.max(maxAttempt, attempts?.length ?? 1) + 1,
        previous: `attempt ${lastFailed.attempt} ${lastFailed.summary.toLowerCase()} at ${formatFactoryClockTime(lastFailed.at)}`,
      }
      : undefined;

    const issueBlockerKeys = issue.dagBlockerKeys?.length
      ? issue.dagBlockerKeys
      : issue.blockedBy.filter((b) => b.state !== "done").map((b) => b.key);

    const isBlocked = issue.state === "requires_human"
      || Boolean(issue.dagBlocked)
      || issueBlockerKeys.length > 0
      || Boolean(planned?.blockedByKeys && planned.blockedByKeys.length > 0)
      || planned?.action === "escalate";

    if (isBlocked) {
      const blockerKeys = planned?.blockedByKeys?.length ? planned.blockedByKeys : issueBlockerKeys;
      blockedRows.push({
        key: issue.id,
        order: null,
        source,
        ref,
        title: issue.title,
        ...(externalUrl ? { externalUrl } : {}),
        decision: "blocked",
        runsOn: "—",
        stopsAt: "—",
        why: blockerKeys.length > 0
          ? `Waits on ${blockerKeys.join(", ")}`
          : (planned?.reason || issue.dagBlockedReason || issue.lastDisposition?.summary || "Needs a person before continuing"),
        ...(attemptInfo ? { attempt: attemptInfo } : {}),
      });
      continue;
    }

    const willDispatch = Boolean(
      planned
      && DISPATCH_ACTIONS.has(planned.action)
      && !planned.deferredByTickCap,
    );

    if (willDispatch && planned) {
      dispatchRows.push({
        key: issue.id,
        order: 0, // assigned below
        source,
        ref,
        title: issue.title,
        ...(externalUrl ? { externalUrl } : {}),
        decision: "dispatch",
        runsOn: planned.reuseOwningThreadId
          ? `Existing worktree · ${input.ownerLabel}`
          : source === "github-ci"
          ? `Isolated fix worktree · ${input.ownerLabel}`
          : `New worktree · ${input.ownerLabel}`,
        stopsAt: humanGate,
        why: source === "github-ci"
          ? (planned.reason || "Red main jumps the queue")
          : (planned.reason || "Oldest ready"),
        ...(attemptInfo ? { attempt: attemptInfo } : {}),
      });
      continue;
    }

    holdRows.push({
      key: issue.id,
      order: null,
      source,
      ref,
      title: issue.title,
      ...(externalUrl ? { externalUrl } : {}),
      decision: "hold",
      runsOn: `New worktree · ${input.ownerLabel}`,
      stopsAt: humanGate,
      why: planned?.deferredByTickCap
        ? "WIP cap: next free slot"
        : (planned?.reason || "Held by WIP cap"),
      ...(attemptInfo ? { attempt: attemptInfo } : {}),
    });
  }

  // Assign 1-based order to dispatch rows (red-main CI prioritized first if not already ordered).
  dispatchRows.sort((a, b) => {
    const aCi = a.source === "github-ci" ? 0 : 1;
    const bCi = b.source === "github-ci" ? 0 : 1;
    return aCi - bCi;
  });
  dispatchRows.forEach((row, idx) => {
    row.order = idx + 1;
  });

  const rows = [...dispatchRows, ...holdRows, ...blockedRows];

  // Optional diff summary against previous plan keys.
  let changedSinceLast: string | undefined;
  if (input.previousPlanKeys) {
    const added = rows.filter((r) => !input.previousPlanKeys!.has(r.key));
    if (added.length > 0) {
      changedSinceLast = added.length === 1
        ? `+1 since last plan (${added[0]!.ref})`
        : `+${added.length} since last plan`;
    }
  }

  return {
    projectKey: input.projectKey,
    computedAt: snapshot.lastTick?.evaluatedAt ?? now,
    sourceCount: rows.length,
    ...(changedSinceLast ? { changedSinceLast } : {}),
    wip: {
      cap: wipCap,
      inFlight: inFlightCount,
      afterDispatch: Math.min(wipCap, inFlightCount + dispatchRows.length),
    },
    rows,
    localOnly: input.localOnly,
    coverage: input.localOnly ? [] : coverage,
  };
}

/** Exact dispatch list shown in GoLiveConfirm (§4.4). */
export function selectGoLiveDispatchRows(plan: FactoryDryRunPlan): FactoryDryRunPlanRow[] {
  return plan.rows.filter((row) => row.decision === "dispatch");
}

// ---------------------------------------------------------------------------
// 6. Failure code → primary action (§6.4)
// ---------------------------------------------------------------------------

export function primaryActionForFailure(
  code: FactoryFailureCode,
  options?: { createdNothing?: boolean; isRefinery?: boolean },
): FactoryFailureActionSpec {
  const createdNothing = options?.createdNothing === true;
  switch (code) {
    case "timeout":
      return createdNothing
        ? {
          primary: { id: "retry", label: "Retry", icon: "refresh" },
          secondary: { id: "open_thread", label: "Open thread" },
          diagnosticsOpenByDefault: true,
          retryingIsSafe: true,
        }
        : {
          primary: { id: "open_thread", label: "Open thread", icon: "thread" },
          secondary: { id: "retry", label: "Retry" },
          diagnosticsOpenByDefault: true,
          retryingIsSafe: false,
        };
    case "transient":
      return createdNothing
        ? {
          primary: { id: "retry", label: "Retry", icon: "refresh" },
          diagnosticsOpenByDefault: false,
          retryingIsSafe: true,
        }
        : {
          primary: { id: "open_thread", label: "Open thread", icon: "thread" },
          secondary: { id: "retry", label: "Retry" },
          diagnosticsOpenByDefault: false,
          retryingIsSafe: false,
        };
    case "dirty_worktree":
      return {
        primary: { id: "open_thread", label: "Open thread", icon: "thread" },
        secondary: { id: "retry", label: "Retry" },
        diagnosticsOpenByDefault: false,
        retryingIsSafe: false,
      };
    case "owner_offline":
      return {
        primary: { id: "reconnect", label: "Reconnect", icon: "plug" },
        secondary: {
          id: options?.isRefinery ? "move_refinery_local" : "handoff_local",
          label: options?.isRefinery ? "Move Refinery to this Mac" : "Hand off to this Mac",
        },
        diagnosticsOpenByDefault: false,
        retryingIsSafe: false,
      };
    case "read_failed":
      return {
        primary: { id: "retry_read", label: "Retry", icon: "refresh" },
        diagnosticsOpenByDefault: false,
        retryingIsSafe: false,
      };
    case "ci_failed":
      return {
        primary: { id: "start_fix_thread", label: "Start fix thread", icon: "play" },
        secondary: { id: "snooze", label: "Snooze" },
        diagnosticsOpenByDefault: false,
        retryingIsSafe: false,
      };
  }
}

export function formatFailureReasonWithSafety(params: {
  baseReason: string;
  createdNothing: boolean;
}): string {
  const trimmed = params.baseReason.trim().replace(/\.$/, "");
  if (params.createdNothing) {
    return `${trimmed}. Nothing was created, so retrying is safe.`;
  }
  return `${trimmed}.`;
}

// ---------------------------------------------------------------------------
// 7. Read health aggregation & stale row preservation (§5.1, §5.2)
// ---------------------------------------------------------------------------

export function aggregateFactoryReadHealth(
  health: FactoryReadHealth,
  refreshing = false,
): FactoryReadHealthAggregate {
  const sources = health.sources;
  const failed = sources.filter((s) => !s.ok);
  const succeeded = sources.filter((s) => s.ok && s.lastSuccessAt !== undefined);

  const oldestStaleAt = failed.reduce<number | undefined>((oldest, source) => {
    const ts = source.lastSuccessAt ?? source.lastAttemptAt;
    return oldest === undefined || ts < oldest ? ts : oldest;
  }, undefined);

  const oldestFailedSuccessAt = failed.reduce<number | undefined>((oldest, source) => {
    if (source.lastSuccessAt === undefined) return oldest;
    return oldest === undefined || source.lastSuccessAt < oldest ? source.lastSuccessAt : oldest;
  }, undefined);

  const latestSuccessAt = succeeded.reduce<number | undefined>((latest, source) => {
    const ts = source.lastSuccessAt!;
    return latest === undefined || ts > latest ? ts : latest;
  }, undefined);

  if (refreshing) {
    return {
      state: "refreshing",
      failedCount: failed.length,
      ...(oldestStaleAt !== undefined ? { oldestStaleAt } : {}),
      ...(oldestFailedSuccessAt !== undefined ? { oldestFailedSuccessAt } : {}),
      ...(latestSuccessAt !== undefined ? { latestSuccessAt } : {}),
      canShowUpdated: false,
    };
  }

  if (failed.length === 0) {
    return {
      state: "ok",
      failedCount: 0,
      ...(latestSuccessAt !== undefined ? { latestSuccessAt } : {}),
      canShowUpdated: true,
    };
  }

  const allFailed = sources.length > 0 && failed.length === sources.length;
  return {
    state: allFailed ? "offline" : "partial",
    failedCount: failed.length,
    ...(oldestStaleAt !== undefined ? { oldestStaleAt } : {}),
    ...(oldestFailedSuccessAt !== undefined ? { oldestFailedSuccessAt } : {}),
    ...(latestSuccessAt !== undefined ? { latestSuccessAt } : {}),
    canShowUpdated: false,
  };
}

/**
 * Pure row-preservation reducer: a failed read NEVER removes previously good rows.
 * Rows only change on a successful read.
 */
export function applyFactoryReadOutcome<T>(
  previous: FactoryPreservedRowsState<T>,
  outcome: FactoryReadOutcome<T>,
): FactoryPreservedRowsState<T> {
  if (outcome.ok) {
    return {
      rows: outcome.rows,
      stale: false,
      lastSuccessAt: outcome.observedAt,
      lastAttemptAt: outcome.observedAt,
    };
  }
  return {
    rows: previous.rows,
    stale: true,
    ...(previous.lastSuccessAt !== undefined ? { lastSuccessAt: previous.lastSuccessAt } : {}),
    lastAttemptAt: outcome.attemptedAt,
    error: outcome.error,
  };
}

// ---------------------------------------------------------------------------
// 8. Action receipt state machine & attempt history (§6.1, §6.2, §6.4)
// ---------------------------------------------------------------------------

export type FactoryActionReceiptEvent =
  | { type: "ack"; ownerLabel: string; message?: string; at: number }
  | { type: "slow"; message?: string; at: number }
  | {
    type: "materialize";
    result: { label: string; itemId?: string };
    at: number;
  }
  | {
    type: "fail";
    failedAt: 0 | 1 | 2;
    code: FactoryFailureCode;
    reason: string;
    createdNothing: boolean;
    diagnostics?: FactoryDiagnostics;
    at: number;
  };

const ALLOWED_RECEIPT_TRANSITIONS: Record<FactoryActionReceiptState, ReadonlySet<FactoryActionReceiptState>> = {
  requested: new Set<FactoryActionReceiptState>(["accepted", "failed", "materialized"]),
  accepted: new Set<FactoryActionReceiptState>(["slow", "materialized", "failed"]),
  slow: new Set<FactoryActionReceiptState>(["materialized", "failed"]),
  failed: new Set<FactoryActionReceiptState>([]),
  materialized: new Set<FactoryActionReceiptState>([]),
};

export function canTransitionFactoryReceipt(
  from: FactoryActionReceiptState,
  to: FactoryActionReceiptState,
): boolean {
  return ALLOWED_RECEIPT_TRANSITIONS[from].has(to);
}

export function transitionFactoryActionReceipt(
  receipt: FactoryActionReceipt,
  event: FactoryActionReceiptEvent,
): FactoryActionReceipt {
  const targetState: FactoryActionReceiptState = event.type === "ack"
    ? "accepted"
    : event.type === "slow"
      ? "slow"
      : event.type === "materialize"
        ? "materialized"
        : "failed";

  if (!canTransitionFactoryReceipt(receipt.state, targetState)) {
    return receipt;
  }

  switch (event.type) {
    case "ack":
      return {
        ...receipt,
        state: "accepted",
        ownerLabel: event.ownerLabel,
        ...(event.message !== undefined ? { message: event.message } : {}),
        updatedAt: event.at,
      };
    case "slow":
      return {
        ...receipt,
        state: "slow",
        message: event.message ?? "Still waiting for owner. Work is in progress.",
        updatedAt: event.at,
      };
    case "materialize":
      return {
        ...receipt,
        state: "materialized",
        result: event.result,
        message: undefined,
        updatedAt: event.at,
      };
    case "fail":
      return {
        ...receipt,
        state: "failed",
        failedAt: event.failedAt,
        failure: {
          code: event.code,
          reason: formatFailureReasonWithSafety({
            baseReason: event.reason,
            createdNothing: event.createdNothing,
          }),
          createdNothing: event.createdNothing,
        },
        message: formatFailureReasonWithSafety({
          baseReason: event.reason,
          createdNothing: event.createdNothing,
        }),
        ...(event.diagnostics ? { diagnostics: event.diagnostics } : {}),
        updatedAt: event.at,
      };
  }
}

export function createRetryFactoryActionReceipt(params: {
  previous: FactoryActionReceipt;
  newId: string;
  at: number;
}): FactoryActionReceipt {
  const prevFailureSummary = params.previous.failure?.code === "timeout"
    ? `timed out at ${formatFactoryClockTime(params.previous.updatedAt)}`
    : `failed at ${formatFactoryClockTime(params.previous.updatedAt)}`;

  return {
    id: params.newId,
    actionKey: params.previous.actionKey,
    attempt: params.previous.attempt + 1,
    verb: params.previous.verb,
    itemTitle: params.previous.itemTitle,
    ...(params.previous.itemId ? { itemId: params.previous.itemId } : {}),
    state: "requested",
    replaces: {
      attempt: params.previous.attempt,
      summary: prevFailureSummary,
    },
    requestedAt: params.at,
    updatedAt: params.at,
  };
}

/**
 * Append-only durable attempt history per item/actionKey (§6.4).
 * Never loses earlier failed attempts when a retry succeeds or receipts are dismissed.
 */
export function appendFactoryItemAttempt(
  existing: readonly FactoryItemAttempt[],
  receipt: FactoryActionReceipt,
): FactoryItemAttempt[] {
  if (receipt.state !== "materialized" && receipt.state !== "failed") {
    return [...existing];
  }
  const alreadyRecorded = existing.some(
    (entry) => entry.actionKey === receipt.actionKey && entry.attempt === receipt.attempt,
  );
  if (alreadyRecorded) return [...existing];

  const nextEntry: FactoryItemAttempt = receipt.state === "materialized"
    ? {
      actionKey: receipt.actionKey,
      attempt: receipt.attempt,
      at: receipt.updatedAt,
      state: "done",
      summary: receipt.result?.label ?? `${receipt.verb} completed`,
      ...(receipt.result ? { result: receipt.result } : {}),
    }
    : {
      actionKey: receipt.actionKey,
      attempt: receipt.attempt,
      at: receipt.updatedAt,
      state: "failed",
      summary: receipt.failure?.reason ?? receipt.message ?? `${receipt.verb} failed`,
      ...(receipt.diagnostics ? { diagnostics: receipt.diagnostics } : {}),
    };

  return [...existing, nextEntry];
}

// ---------------------------------------------------------------------------
// 9. Selection resolver (§6.1 — NEVER fall back to selectableRail[0])
// ---------------------------------------------------------------------------

export type FactoryQueueSelection =
  | { kind: "item"; itemId: string }
  | { kind: "receipt"; receiptId: string }
  | { kind: "problem"; problemKey: string }
  | { kind: "setup"; stepId: FactorySetupStepId }
  | { kind: "none" };

export interface FactoryQueueSelectionInput {
  explicitSelection: FactoryQueueSelection;
  availableItemIds: ReadonlySet<string>;
  pinnedReceipts: readonly FactoryActionReceipt[];
  availableProblemKeys: ReadonlySet<string>;
  activeSetupStep?: FactorySetupStepId;
}

/**
 * Enforces DESIGN_SPEC §6.1: selection ONLY holds what the user explicitly picked,
 * a pinned receipt they triggered, the materialized result of that receipt, a
 * selected problem, or an active setup step — NEVER silently jumping to rail[0].
 */
export function resolveFactoryQueueSelection(
  input: FactoryQueueSelectionInput,
): FactoryQueueSelection {
  const { explicitSelection, availableItemIds, pinnedReceipts, availableProblemKeys, activeSetupStep } = input;

  if (explicitSelection.kind === "receipt") {
    const receipt = pinnedReceipts.find((r) => r.id === explicitSelection.receiptId);
    if (receipt) {
      if (receipt.state === "materialized" && receipt.result?.itemId && availableItemIds.has(receipt.result.itemId)) {
        return { kind: "item", itemId: receipt.result.itemId };
      }
      return explicitSelection;
    }
  }

  if (explicitSelection.kind === "item") {
    if (availableItemIds.has(explicitSelection.itemId)) {
      return explicitSelection;
    }
  }

  if (explicitSelection.kind === "problem") {
    if (availableProblemKeys.has(explicitSelection.problemKey)) {
      return explicitSelection;
    }
  }

  if (explicitSelection.kind === "setup" && activeSetupStep) {
    return explicitSelection;
  }

  // Fallback priority: newest active/unsettled pinned receipt → setup step (if active) → none.
  const activeReceipt = pinnedReceipts.find((r) => r.state !== "materialized");
  if (activeReceipt) {
    return { kind: "receipt", receiptId: activeReceipt.id };
  }
  if (activeSetupStep) {
    return { kind: "setup", stepId: activeSetupStep };
  }
  return { kind: "none" };
}

// ---------------------------------------------------------------------------
// 10. Fleet health & Stuck problems — single shared derivation (§7.2–7.4)
// ---------------------------------------------------------------------------

export interface FactoryFleetWorkerInput {
  id: string;
  itemTitle: string;
  itemRef: string;
  step: string;
  stepIndex?: number;
  stepTotal?: number;
  host: FactoryHostRef;
  lastProgressAt: number;
  subjectItemId?: string;
  events?: Array<{ at: number; text: string }>;
  diagnostics?: FactoryDiagnostics;
}

export interface FactoryBlockedItemInput {
  id: string;
  title: string;
  owner: FactoryHostRef;
  ciFailedAt: number;
  hasRunningThread: boolean;
  subjectItemId?: string;
  events?: Array<{ at: number; text: string }>;
  diagnostics?: FactoryDiagnostics;
}

export interface FactoryFleetAndProblemsInput {
  workers: readonly FactoryFleetWorkerInput[];
  refinery: FactoryFleetRefineryStatus;
  blockedItems?: readonly FactoryBlockedItemInput[];
  readHealth?: FactoryReadHealth;
  now: number;
}

export function classifyFactoryWorkerState(
  worker: Pick<FactoryFleetWorkerInput, "host" | "lastProgressAt">,
  now: number,
): FactoryWorkerState {
  if (!worker.host.online) return "stuck";
  const elapsed = Math.max(0, now - worker.lastProgressAt);
  if (elapsed >= FACTORY_HEALTH_THRESHOLDS_MS.stalledWorkerMs) return "stuck";
  if (elapsed >= FACTORY_HEALTH_THRESHOLDS_MS.staleWorkerMs) return "stale";
  return "working";
}

const PROBLEM_KIND_ORDER: Record<FactoryProblemKind, number> = {
  offline: 0,
  stalled: 1,
  blocked: 2,
  read: 3,
};

const WORKER_STATE_ORDER: Record<FactoryWorkerState, number> = {
  stuck: 0,
  stale: 1,
  working: 2,
};

export function deriveFactoryFleetHealthAndProblems(
  input: FactoryFleetAndProblemsInput,
): { fleetHealth: FactoryFleetHealth; problems: FactoryProblem[] } {
  const { now, refinery } = input;
  const problemsByKey = new Map<string, FactoryProblem>();
  const offlineHosts = new Map<string, {
    host: FactoryHostRef;
    since: number;
    isRefinery: boolean;
    repoLabel?: string;
    events: Array<{ at: number; text: string }>;
    diagnostics?: FactoryDiagnostics;
  }>();

  const recordOfflineHost = (params: {
    host: FactoryHostRef;
    fallbackSince: number;
    isRefinery: boolean;
    repoLabel?: string;
    events?: Array<{ at: number; text: string }>;
    diagnostics?: FactoryDiagnostics;
  }) => {
    const existing = offlineHosts.get(params.host.hostId);
    const since = params.host.offlineSince ?? params.fallbackSince;
    if (!existing) {
      offlineHosts.set(params.host.hostId, {
        host: params.host,
        since,
        isRefinery: params.isRefinery,
        repoLabel: params.repoLabel,
        events: params.events ? [...params.events] : [],
        diagnostics: params.diagnostics,
      });
    } else {
      existing.since = Math.min(existing.since, since);
      if (params.isRefinery) {
        existing.isRefinery = true;
        if (params.repoLabel) existing.repoLabel = params.repoLabel;
      }
      if (params.events?.length && existing.events.length === 0) {
        existing.events = [...params.events];
      }
      if (params.diagnostics && !existing.diagnostics) {
        existing.diagnostics = params.diagnostics;
      }
    }
  };

  // 1. Refinery offline check
  if (refinery.state === "offline" && refinery.host && !refinery.host.online) {
    recordOfflineHost({
      host: refinery.host,
      fallbackSince: now - FACTORY_HEALTH_THRESHOLDS_MS.hostOfflineMs,
      isRefinery: true,
      repoLabel: refinery.repoLabel,
      events: refinery.events,
      diagnostics: refinery.diagnostics,
    });
  }

  // 2. Classify every worker from the exact same thresholds
  const classifiedWorkers: FactoryFleetWorker[] = input.workers.map((worker) => {
    const state = classifyFactoryWorkerState(worker, now);
    if (!worker.host.online) {
      recordOfflineHost({
        host: worker.host,
        fallbackSince: worker.lastProgressAt,
        isRefinery: false,
      });
    }
    if (state === "stuck") {
      const code: FactoryFailureCode = !worker.host.online ? "owner_offline" : "timeout";
      const spec = primaryActionForFailure(code, { createdNothing: false, isRefinery: false });
      const age = formatFactoryAgeCompact(worker.lastProgressAt, now);
      const stepPrefix = worker.stepIndex !== undefined && worker.stepTotal !== undefined
        ? `Step ${worker.stepIndex} of ${worker.stepTotal} (${worker.step})`
        : worker.step;
      const reason = !worker.host.online
        ? `${stepPrefix} has made no progress for ${age}. Waiting for ${worker.host.label}.`
        : `${stepPrefix} has made no progress for ${age} on ${worker.host.label}.`;

      const key = `stalled:${worker.id}`;
      problemsByKey.set(key, {
        key,
        kind: "stalled",
        title: worker.itemTitle,
        owner: worker.host,
        reason,
        since: worker.lastProgressAt,
        action: { id: spec.primary.id, label: spec.primary.label },
        ...(spec.secondary ? { secondary: spec.secondary } : {}),
        ...(worker.subjectItemId ? { subjectItemId: worker.subjectItemId } : {}),
        code,
        events: (worker.events ?? []).slice(0, 3),
        ...(worker.diagnostics ? { diagnostics: worker.diagnostics } : {}),
      });
    }
    return {
      id: worker.id,
      itemTitle: worker.itemTitle,
      itemRef: worker.itemRef,
      step: worker.step,
      host: worker.host,
      state,
      lastProgressAt: worker.lastProgressAt,
      ...(worker.subjectItemId ? { subjectItemId: worker.subjectItemId } : {}),
      ...(worker.events ? { events: worker.events } : {}),
      ...(worker.diagnostics ? { diagnostics: worker.diagnostics } : {}),
    };
  });

  // 3. Emit ONE `offline` problem per distinct offline host (§7.3)
  for (const [hostId, entry] of offlineHosts) {
    const spec = primaryActionForFailure("owner_offline", { isRefinery: entry.isRefinery });
    const sinceClock = formatFactoryClockTime(entry.since);
    const key = `offline:${hostId}`;
    const title = entry.isRefinery
      ? `${entry.repoLabel ? `${entry.repoLabel} · ` : ""}repository delivery paused`
      : `${entry.host.label} offline`;
    const reason = entry.isRefinery
      ? `Refinery is pinned to ${entry.host.label}, which stopped answering at ${sinceClock}.`
      : `${entry.host.label} stopped answering heartbeats at ${sinceClock}.`;
    problemsByKey.set(key, {
      key,
      kind: "offline",
      title,
      owner: entry.host,
      reason,
      since: entry.since,
      action: { id: spec.primary.id, label: spec.primary.label },
      ...(spec.secondary ? { secondary: spec.secondary } : {}),
      code: "owner_offline",
      events: entry.events.slice(0, 3),
      ...(entry.diagnostics ? { diagnostics: entry.diagnostics } : {}),
    });
  }

  // 4. Blocked CI items (with no active thread)
  for (const item of input.blockedItems ?? []) {
    if (item.hasRunningThread) continue;
    const spec = primaryActionForFailure("ci_failed");
    const age = formatFactoryAgeCompact(item.ciFailedAt, now);
    const key = `blocked:${item.id}`;
    problemsByKey.set(key, {
      key,
      kind: "blocked",
      title: item.title,
      owner: item.owner,
      reason: `CI failed ${age} ago and no thread is working on it.`,
      since: item.ciFailedAt,
      action: { id: spec.primary.id, label: spec.primary.label },
      ...(spec.secondary ? { secondary: spec.secondary } : {}),
      ...(item.subjectItemId ? { subjectItemId: item.subjectItemId } : {}),
      code: "ci_failed",
      events: (item.events ?? []).slice(0, 3),
      ...(item.diagnostics ? { diagnostics: item.diagnostics } : {}),
    });
  }

  // 5. Read sources failing for ≥ 5m
  for (const source of input.readHealth?.sources ?? []) {
    if (source.ok) continue;
    const failedSince = source.failingSince ?? source.lastSuccessAt ?? source.lastAttemptAt;
    if (now - failedSince < FACTORY_HEALTH_THRESHOLDS_MS.readProblemMs) continue;
    const spec = primaryActionForFailure("read_failed");
    const key = `read:${source.id}`;
    const errorLead = source.error ? `Read failed (${source.error}).` : "The last read timed out.";
    const rowsSentence = source.lastSuccessAt !== undefined
      ? ` Showing rows from ${formatFactoryClockTime(source.lastSuccessAt)}.`
      : " No rows have loaded yet.";
    problemsByKey.set(key, {
      key,
      kind: "read",
      title: `${source.label} on ${source.scopeLabel}`,
      owner: {
        hostId: `read:${source.scopeLabel}`,
        label: source.scopeLabel,
        local: source.scopeLabel === "This Mac" || source.scopeLabel === "Local",
        online: true,
      },
      reason: `${errorLead}${rowsSentence}`,
      since: failedSince,
      action: { id: spec.primary.id, label: spec.primary.label },
      code: "read_failed",
      events: [
        {
          at: source.lastAttemptAt,
          text: source.error ? `Read failed (${source.error})` : "Read timed out",
        },
      ],
      ...(source.error
        ? {
          diagnostics: {
            code: "read_failed",
            lines: [`${formatFactoryClockTime(source.lastAttemptAt)} read ${source.id} error=${source.error}`],
          },
        }
        : {}),
    });
  }

  // Sort problems: offline → stalled → blocked → read; oldest `since` first within kind (§7.3).
  const problems = [...problemsByKey.values()].sort((a, b) => {
    const kindDiff = PROBLEM_KIND_ORDER[a.kind] - PROBLEM_KIND_ORDER[b.kind];
    if (kindDiff !== 0) return kindDiff;
    if (a.since !== b.since) return a.since - b.since;
    return a.key.localeCompare(b.key);
  });

  // Sort workers worst-first: stuck → stale → working; oldest lastProgressAt first within state (§7.4).
  classifiedWorkers.sort((a, b) => {
    const stateDiff = WORKER_STATE_ORDER[a.state] - WORKER_STATE_ORDER[b.state];
    if (stateDiff !== 0) return stateDiff;
    if (a.lastProgressAt !== b.lastProgressAt) return a.lastProgressAt - b.lastProgressAt;
    return a.id.localeCompare(b.id);
  });

  const fleetHealth: FactoryFleetHealth = {
    workers: classifiedWorkers,
    refinery,
    needRecovery: problems.length,
    observedAt: now,
  };

  return { fleetHealth, problems };
}

// ---------------------------------------------------------------------------
// 11. Pure Action Receipt Store Reducers (DST-verifiable, bounded memory)
// ---------------------------------------------------------------------------

export const FACTORY_ACTION_RECEIPTS_MAX = 20;
export const FACTORY_ITEM_ATTEMPTS_MAX_PER_ITEM = 20;
export const FACTORY_ITEM_ATTEMPTS_MAX_ITEMS = 200;

export interface FactoryActionReceiptStoreState {
  receipts: FactoryActionReceipt[];
  attemptsByItem: Record<string, FactoryItemAttempt[]>;
  nextSeq: number;
}

export function capFactoryItemAttempts(
  entries: readonly FactoryItemAttempt[],
  maxPerItem = FACTORY_ITEM_ATTEMPTS_MAX_PER_ITEM,
): FactoryItemAttempt[] {
  if (entries.length <= maxPerItem) return [...entries];
  // Preserve the earliest failed attempt (if outside the tail window) plus the newest attempts.
  const tail = entries.slice(entries.length - maxPerItem);
  const firstFailed = entries.find((e) => e.state === "failed");
  if (firstFailed && !tail.includes(firstFailed) && maxPerItem >= 2) {
    return [firstFailed, ...entries.slice(entries.length - (maxPerItem - 1))];
  }
  return tail;
}

export function capFactoryAttemptsMap(
  map: Readonly<Record<string, readonly FactoryItemAttempt[]>>,
  maxItems = FACTORY_ITEM_ATTEMPTS_MAX_ITEMS,
  maxPerItem = FACTORY_ITEM_ATTEMPTS_MAX_PER_ITEM,
): Record<string, FactoryItemAttempt[]> {
  const keys = Object.keys(map);
  const capped: Record<string, FactoryItemAttempt[]> = {};
  if (keys.length <= maxItems) {
    for (const key of keys) {
      capped[key] = capFactoryItemAttempts(map[key] ?? [], maxPerItem);
    }
    return capped;
  }
  // Evict least-recently-updated item buckets beyond maxItems.
  const ranked = keys
    .map((key) => {
      const list = map[key] ?? [];
      const latestAt = list.reduce((max, e) => (e.at > max ? e.at : max), 0);
      return { key, latestAt };
    })
    .sort((a, b) => b.latestAt - a.latestAt)
    .slice(0, maxItems);
  for (const { key } of ranked) {
    capped[key] = capFactoryItemAttempts(map[key] ?? [], maxPerItem);
  }
  return capped;
}

function capReceiptList(receipts: readonly FactoryActionReceipt[]): FactoryActionReceipt[] {
  if (receipts.length <= FACTORY_ACTION_RECEIPTS_MAX) return [...receipts];
  const active: FactoryActionReceipt[] = [];
  const terminal: FactoryActionReceipt[] = [];
  for (const receipt of receipts) {
    if (receipt.state === "materialized" || receipt.state === "failed") {
      terminal.push(receipt);
    } else {
      active.push(receipt);
    }
  }
  const remainingSlots = Math.max(0, FACTORY_ACTION_RECEIPTS_MAX - active.length);
  return [...active, ...terminal.slice(0, remainingSlots)];
}

function highestKnownAttemptForAction(
  state: FactoryActionReceiptStoreState,
  actionKey: string,
  itemId?: string,
): number {
  let maxAttempt = 0;
  for (const receipt of state.receipts) {
    if (receipt.actionKey === actionKey && receipt.attempt > maxAttempt) {
      maxAttempt = receipt.attempt;
    }
  }
  const itemKey = itemId ?? actionKey;
  const checkBuckets = itemId && itemId !== actionKey
    ? [state.attemptsByItem[itemKey], state.attemptsByItem[actionKey]]
    : [state.attemptsByItem[itemKey]];
  for (const bucket of checkBuckets) {
    if (!bucket) continue;
    for (const entry of bucket) {
      if (entry.actionKey === actionKey && entry.attempt > maxAttempt) {
        maxAttempt = entry.attempt;
      }
    }
  }
  return maxAttempt;
}

function recordTerminalAttemptInMap(
  prevMap: Record<string, FactoryItemAttempt[]>,
  receipt: FactoryActionReceipt,
): Record<string, FactoryItemAttempt[]> {
  if (receipt.state !== "materialized" && receipt.state !== "failed") return prevMap;
  const itemKey = receipt.itemId ?? receipt.actionKey;
  const existing = prevMap[itemKey] ?? [];
  const appended = appendFactoryItemAttempt(existing, receipt);
  if (appended.length === existing.length) return prevMap;
  const cappedList = capFactoryItemAttempts(appended);
  const nextMap: Record<string, FactoryItemAttempt[]> = {
    ...prevMap,
    [itemKey]: cappedList,
  };
  return Object.keys(nextMap).length > FACTORY_ITEM_ATTEMPTS_MAX_ITEMS
    ? capFactoryAttemptsMap(nextMap)
    : nextMap;
}

export function createFactoryActionReceiptStoreState(
  initial?: Partial<Pick<FactoryActionReceiptStoreState, "receipts" | "attemptsByItem">>,
): FactoryActionReceiptStoreState {
  return {
    receipts: capReceiptList(initial?.receipts ?? []),
    attemptsByItem: capFactoryAttemptsMap(initial?.attemptsByItem ?? {}),
    nextSeq: 1,
  };
}

export function beginFactoryActionReceipt(
  state: FactoryActionReceiptStoreState,
  params: {
    id?: string;
    actionKey: string;
    retryPolicy?: FactoryActionReceipt["retryPolicy"];
    verb: string;
    itemTitle: string;
    itemId?: string;
    at: number;
  },
): { state: FactoryActionReceiptStoreState; receipt: FactoryActionReceipt } {
  const attempt = highestKnownAttemptForAction(state, params.actionKey, params.itemId) + 1;
  const seq = state.nextSeq;
  const id = params.id ?? `rcpt_${params.actionKey}_${attempt}_${params.at}_${seq}`;
  const receipt: FactoryActionReceipt = {
    id,
    actionKey: params.actionKey,
    ...(params.retryPolicy ? { retryPolicy: params.retryPolicy } : {}),
    attempt,
    verb: params.verb,
    itemTitle: params.itemTitle,
    ...(params.itemId ? { itemId: params.itemId } : {}),
    state: "requested",
    requestedAt: params.at,
    updatedAt: params.at,
  };
  const nextReceipts = capReceiptList([
    receipt,
    ...state.receipts.filter((r) => r.id !== id),
  ]);
  return {
    receipt,
    state: {
      receipts: nextReceipts,
      attemptsByItem: state.attemptsByItem,
      nextSeq: seq + 1,
    },
  };
}

export function applyFactoryReceiptTransition(
  state: FactoryActionReceiptStoreState,
  id: string,
  event: FactoryActionReceiptEvent,
): { state: FactoryActionReceiptStoreState; changed: boolean; receipt?: FactoryActionReceipt } {
  let changed = false;
  let updatedReceipt: FactoryActionReceipt | undefined;
  const nextReceipts = state.receipts.map((r) => {
    if (r.id !== id) return r;
    const next = transitionFactoryActionReceipt(r, event);
    if (next === r) return r;
    changed = true;
    updatedReceipt = next;
    return next;
  });
  if (!changed || !updatedReceipt) {
    return { state, changed: false };
  }
  const nextAttempts = recordTerminalAttemptInMap(state.attemptsByItem, updatedReceipt);
  return {
    changed: true,
    receipt: updatedReceipt,
    state: {
      receipts: nextReceipts,
      attemptsByItem: nextAttempts,
      nextSeq: state.nextSeq,
    },
  };
}

export function retryFactoryActionReceipt(
  state: FactoryActionReceiptStoreState,
  previousId: string,
  params: { newId?: string; at: number },
): { state: FactoryActionReceiptStoreState; receipt?: FactoryActionReceipt } {
  const previous = state.receipts.find((r) => r.id === previousId);
  if (!previous || previous.state !== "failed" || previous.retryPolicy === "review_evidence") {
    return { state };
  }
  const nextAttempt = Math.max(
    previous.attempt,
    highestKnownAttemptForAction(state, previous.actionKey, previous.itemId),
  ) + 1;
  const seq = state.nextSeq;
  const nextId = params.newId ?? `rcpt_${previous.actionKey}_${nextAttempt}_${params.at}_${seq}`;
  const retryReceipt = createRetryFactoryActionReceipt({
    previous: { ...previous, attempt: nextAttempt - 1 },
    newId: nextId,
    at: params.at,
  });
  const nextReceipts = capReceiptList([
    retryReceipt,
    ...state.receipts.filter((r) => r.id !== previousId),
  ]);
  return {
    receipt: retryReceipt,
    state: {
      receipts: nextReceipts,
      attemptsByItem: state.attemptsByItem,
      nextSeq: seq + 1,
    },
  };
}

export function dismissFactoryActionReceipt(
  state: FactoryActionReceiptStoreState,
  id: string,
): FactoryActionReceiptStoreState {
  let removed = false;
  const nextReceipts = state.receipts.filter((r) => {
    if (r.id !== id) return true;
    // Only terminal receipts may be dismissed (§6.2).
    if (r.state === "materialized" || r.state === "failed") {
      removed = true;
      return false;
    }
    return true;
  });
  if (!removed) return state;
  return {
    receipts: nextReceipts,
    attemptsByItem: state.attemptsByItem,
    nextSeq: state.nextSeq,
  };
}

export function sweepFactoryActionReceiptTimeouts(
  state: FactoryActionReceiptStoreState,
  now: number,
): { state: FactoryActionReceiptStoreState; changed: boolean } {
  let changed = false;
  let nextAttempts = state.attemptsByItem;
  const nextReceipts = state.receipts.map((r) => {
    if (r.state === "requested" && now - r.requestedAt >= FACTORY_HEALTH_THRESHOLDS_MS.receiptAckTimeoutMs) {
      changed = true;
      const failedReceipt = transitionFactoryActionReceipt(r, {
        type: "fail",
        failedAt: 1,
        code: "timeout",
        reason: r.retryPolicy === "review_evidence"
          ? "The owner has not confirmed the action. Check the current evidence before approving again."
          : "The host did not acknowledge the action within 10s.",
        createdNothing: r.retryPolicy !== "review_evidence",
        at: now,
      });
      nextAttempts = recordTerminalAttemptInMap(nextAttempts, failedReceipt);
      return failedReceipt;
    }
    if (r.state === "accepted" && now - r.updatedAt >= FACTORY_HEALTH_THRESHOLDS_MS.receiptSlowMs) {
      changed = true;
      return transitionFactoryActionReceipt(r, { type: "slow", at: now });
    }
    return r;
  });
  if (!changed) return { state, changed: false };
  return {
    changed: true,
    state: {
      receipts: nextReceipts,
      attemptsByItem: nextAttempts,
      nextSeq: state.nextSeq,
    },
  };
}

// ---------------------------------------------------------------------------
// 12. Pure Read Health Reducers (stale-fenced, O(1) identity-preserving)
// ---------------------------------------------------------------------------

export type FactoryReadHealthMap = Readonly<Record<string, FactoryReadSourceStatus>>;

export function recordFactoryReadSuccess(
  prev: FactoryReadHealthMap,
  params: {
    id: FactoryReadSourceId;
    label: string;
    scopeLabel: string;
    observedAt: number;
  },
): FactoryReadHealthMap {
  const existing = prev[params.id];
  // Fence stale out-of-order responses whose timestamp predates the latest attempt.
  if (existing && params.observedAt < existing.lastAttemptAt) {
    return prev;
  }
  const nextSuccessAt = existing?.lastSuccessAt !== undefined
    ? Math.max(existing.lastSuccessAt, params.observedAt)
    : params.observedAt;
  if (
    existing
    && existing.ok
    && existing.label === params.label
    && existing.scopeLabel === params.scopeLabel
    && existing.lastSuccessAt === nextSuccessAt
    && existing.lastAttemptAt === params.observedAt
  ) {
    return prev;
  }
  return {
    ...prev,
    [params.id]: {
      id: params.id,
      label: params.label,
      scopeLabel: params.scopeLabel,
      ok: true,
      lastSuccessAt: nextSuccessAt,
      lastAttemptAt: params.observedAt,
    },
  };
}

export function recordFactoryReadFailure(
  prev: FactoryReadHealthMap,
  params: {
    id: FactoryReadSourceId;
    label: string;
    scopeLabel: string;
    error: string;
    attemptedAt: number;
  },
): FactoryReadHealthMap {
  const existing = prev[params.id];
  // Fence stale out-of-order failures whose timestamp predates a newer attempt/success.
  if (existing && params.attemptedAt < existing.lastAttemptAt) {
    return prev;
  }
  const failingSince = existing && !existing.ok && existing.failingSince !== undefined
    ? Math.min(existing.failingSince, params.attemptedAt)
    : params.attemptedAt;
  if (
    existing
    && !existing.ok
    && existing.label === params.label
    && existing.scopeLabel === params.scopeLabel
    && existing.error === params.error
    && existing.failingSince === failingSince
    && existing.lastAttemptAt === params.attemptedAt
  ) {
    return prev;
  }
  return {
    ...prev,
    [params.id]: {
      id: params.id,
      label: params.label,
      scopeLabel: params.scopeLabel,
      ok: false,
      ...(existing?.lastSuccessAt !== undefined ? { lastSuccessAt: existing.lastSuccessAt } : {}),
      lastAttemptAt: params.attemptedAt,
      failingSince,
      error: params.error,
    },
  };
}

export function pruneFactoryReadHealthProjects(
  prev: FactoryReadHealthMap,
  activeProjectKeys: ReadonlySet<string>,
): FactoryReadHealthMap {
  let changed = false;
  const next: Record<string, FactoryReadSourceStatus> = {};
  for (const [id, status] of Object.entries(prev)) {
    if (id.startsWith("inventory:") || id.startsWith("policy:")) {
      const projectKey = id.slice(id.indexOf(":") + 1);
      if (!activeProjectKeys.has(projectKey)) {
        changed = true;
        continue;
      }
    }
    next[id] = status;
  }
  return changed ? next : prev;
}

export interface FactoryInventoryHealthSyncItem {
  projectKey: string;
  label: string;
  error?: string;
  observedAt?: number;
}

/**
 * Batch-sync changed project inventory read entries in O(changed) without
 * rewriting unchanged project keys or bumping failure timestamps on unrelated errors.
 */
export function syncFactoryInventoryReadHealth(
  prev: FactoryReadHealthMap,
  changedEntries: readonly FactoryInventoryHealthSyncItem[],
  now: number,
): FactoryReadHealthMap {
  let current = prev;
  for (const entry of changedEntries) {
    const sourceId: FactoryReadSourceId = `inventory:${entry.projectKey}`;
    if (entry.error) {
      const existing = current[sourceId];
      // Preserve lastAttemptAt if this exact failure is already recorded to avoid churn.
      const attemptedAt = existing && !existing.ok && existing.error === entry.error
        ? existing.lastAttemptAt
        : now;
      current = recordFactoryReadFailure(current, {
        id: sourceId,
        label: "Pull requests",
        scopeLabel: entry.label,
        error: entry.error,
        attemptedAt,
      });
    } else if (entry.observedAt !== undefined) {
      current = recordFactoryReadSuccess(current, {
        id: sourceId,
        label: "Pull requests",
        scopeLabel: entry.label,
        observedAt: entry.observedAt,
      });
    }
  }
  return current;
}

// ---------------------------------------------------------------------------
// 13. Indexed Blocked-CI Selector (O(Q + R), project-scoped)
// ---------------------------------------------------------------------------

export interface FactoryBlockedCiQueueCandidate {
  id: string;
  projectKey: string;
  section: string;
  hasOwningThread: boolean;
  prNumber?: number;
  title: string;
  checksFailed: boolean;
  agentRunning: boolean;
  updatedAt?: number;
}

export function selectFactoryBlockedCiItems(params: {
  primaryProjectKey?: string;
  primaryOwner: FactoryHostRef;
  localHost: FactoryHostRef;
  autopilotRunPrNumbers: readonly number[];
  queueItems: readonly FactoryBlockedCiQueueCandidate[];
  now: number;
}): FactoryBlockedItemInput[] {
  const { primaryProjectKey, primaryOwner, localHost, autopilotRunPrNumbers, queueItems, now } = params;
  const runPrSet = new Set<number>(autopilotRunPrNumbers);
  const blocked: FactoryBlockedItemInput[] = [];
  for (const qItem of queueItems) {
    if (qItem.prNumber === undefined || !qItem.checksFailed || qItem.agentRunning) continue;
    const ownedByPrimaryRun = Boolean(
      primaryProjectKey
      && qItem.projectKey === primaryProjectKey
      && runPrSet.has(qItem.prNumber),
    );
    const factoryOwnsRun = ownedByPrimaryRun || (qItem.hasOwningThread && qItem.section === "background");
    if (!factoryOwnsRun) continue;
    blocked.push({
      id: qItem.id,
      title: `#${qItem.prNumber} ${qItem.title}`,
      owner: primaryProjectKey && qItem.projectKey === primaryProjectKey ? primaryOwner : localHost,
      ciFailedAt: qItem.updatedAt ?? now,
      hasRunningThread: false,
      subjectItemId: qItem.id,
    });
  }
  return blocked;
}
